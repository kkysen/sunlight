import type { Building } from "./buildings";
import { decksAt, type DeckData } from "./decks";
import { CELL_UNITS, type Ground, type TerrainField } from "./terrainTiles";
import { gridToLat, gridToLng, TileBuilding, type DecodedTile } from "./tiles";
import { type DecodedTreeTile } from "./treeTiles";
import { latToGrid, lngToGrid, type WalkGraph } from "./walkGraph";
import { KIND_MASK, WALK_FLAGS, WALK_KINDS } from "./walkTiles";

/**
 * Ground heights, in meters above NAVD88, under buildings, trees, and walks.
 * Each is `NaN` where the terrain isn't loaded, which every consumer treats as flat ground.
 * Routing casts its shadows in 3D with the building bases and the walks' ground (`src/shadowIndex.ts`, `src/route.ts`),
 * and the map with the building bases (`src/landedShadow.ts`).
 */

/** Per terrain field, per building tile, the bases already computed. */
const buildingBaseCache = new WeakMap<Ground, WeakMap<DecodedTile, Float32Array>>();
const treeBaseCache = new WeakMap<Ground, WeakMap<DecodedTreeTile, Float32Array>>();

/**
 * The ground under each building of a tile: the mean of the terrain at the vertices of its outer ring
 * (each polygon of a multi-polygon building is its own building in a decoded tile, so it gets its own base),
 * `NaN` when any of them is outside the loaded terrain (or the building has no vertices).
 * Computed once per tile and terrain, then cached.
 */
export function buildingBases(tile: DecodedTile, terrain: Ground): Float32Array {
  const cached = cacheFor(buildingBaseCache, terrain).get(tile);
  if (cached !== undefined) {
    return cached;
  }
  const bases = new Float32Array(tile.count);
  for (let i = 0; i < tile.count; i++) {
    const ring = tile.ringStarts[i] ?? 0;
    const start = tile.pointStarts[ring] ?? 0;
    const end = tile.pointStarts[ring + 1] ?? 0;
    let sum = 0;
    for (let p = start; p < end; p++) {
      sum += terrain.groundAt(lngToGrid(tile.coords[2 * p] ?? 0), latToGrid(tile.coords[2 * p + 1] ?? 0));
    }
    bases[i] = end > start ? sum / (end - start) : NaN;
  }
  cacheFor(buildingBaseCache, terrain).set(tile, bases);
  return bases;
}

/** Read each building's base on `ground`, `NaN` where unknown. */
export function buildingBaseReader(ground: Ground): (building: Building) => number {
  // A tile's buildings come together, so its bases are kept at hand.
  let lastTile: DecodedTile | null = null;
  let lastBases: Float32Array = new Float32Array(0);
  return (building) => {
    if (!(building instanceof TileBuilding)) {
      return buildingBaseM(building, ground);
    }
    if (building.tile !== lastTile) {
      lastTile = building.tile;
      lastBases = buildingBases(lastTile, ground);
    }
    return lastBases[building.index] ?? NaN;
  };
}

/**
 * A base for a building not from a tile, the same way `buildingBases` does for a tile's:
 * the mean ground at its outer ring's corners, `NaN` where unknown.
 */
function buildingBaseM(building: Building, ground: Ground): number {
  const ring = building.rings[0] ?? [];
  const first = ring[0];
  const last = ring[ring.length - 1];
  // Without a repeated closing point, as a decoded tile stores rings.
  const count = ring.length > 1 && first !== undefined && last !== undefined && first[0] === last[0] && first[1] === last[1]
    ? ring.length - 1
    : ring.length;
  let sum = 0;
  for (let i = 0; i < count; i++) {
    const [lng, lat] = ring[i] as [number, number];
    sum += ground.groundAt(lngToGrid(lng), latToGrid(lat));
  }
  return count > 0 ? sum / count : NaN;
}

/** The terrain at each tree's trunk, `NaN` outside the loaded terrain; cached per tile and terrain. */
export function treeBases(tile: DecodedTreeTile, terrain: Ground): Float32Array {
  const cached = cacheFor(treeBaseCache, terrain).get(tile);
  if (cached !== undefined) {
    return cached;
  }
  const bases = new Float32Array(tile.trees.length);
  tile.trees.forEach((tree, i) => {
    bases[i] = terrain.groundAt(lngToGrid(tree.lng), latToGrid(tree.lat));
  });
  cacheFor(treeBaseCache, terrain).set(tile, bases);
  return bases;
}

function cacheFor<K extends object>(
  caches: WeakMap<Ground, WeakMap<K, Float32Array>>,
  terrain: Ground,
): WeakMap<K, Float32Array> {
  let cache = caches.get(terrain);
  if (cache === undefined) {
    cache = new WeakMap();
    caches.set(terrain, cache);
  }
  return cache;
}

/** An edge's ground, linear between its breakpoints: `distanceM` along the edge from its node `a`, and the ground there. */
export interface EdgeProfile {
  distanceM: Float32Array;
  heightM: Float32Array;
}

/** How far the ground may stray from its profile's straight pieces, in meters. */
export const PROFILE_TOLERANCE_M = 0.25;

/** The part of {@link PROFILE_TOLERANCE_M} the samples may stray from the ground between them; Douglas-Peucker gets the rest. */
const SAMPLE_TOLERANCE_M = 0.05;
const MAX_REFINE_DEPTH = 6;

/**
 * The profile's height `distanceM` along its edge (clamped to the edge), or `NaN` where the profile is unknown.
 * A profile is unknown for the whole edge or for none of it.
 */
export function heightAlong(profile: EdgeProfile, distanceM: number): number {
  const { distanceM: d, heightM: h } = profile;
  const last = d.length - 1;
  if (!(distanceM > (d[0] as number))) {
    return h[0] as number;
  }
  if (distanceM >= (d[last] as number)) {
    return h[last] as number;
  }
  let i = 1;
  while ((d[i] as number) < distanceM) {
    i++;
  }
  const span = (d[i] as number) - (d[i - 1] as number);
  const t = span > 0 ? (distanceM - (d[i - 1] as number)) / span : 0;
  return (h[i - 1] as number) * (1 - t) + (h[i] as number) * t;
}

/**
 * Steepest a bridge's path climbs to a deck over it that it's on, with some meters for what the heights are off by:
 * a path on a low bridge can pass under a highway's deck, whose height isn't its own.
 */
const MAX_DECK_GRADE = 0.12;
const DECK_GRADE_SLACK_M = 2;

/** A deck whose surface is less than this over a path, in meters, leaves no room to walk under it, so the path is on it. */
const MIN_UNDERPASS_M = 4;

/**
 * A path mapped as a bridge is taken to be on a road's deck up to this far over it, in meters.
 * Beside a street over a cutting, the terrain already dips into it. Of the walks this puts on a deck in three sample areas,
 * OpenStreetMap has a higher bridge over about one meter in 13, which really is under it.
 */
const MAX_BRIDGE_RISE_M = 10;

/** How often a deck's height is read along a bridge's edge, in meters. */
const DECK_SAMPLE_M = 8;

/** Whether a path can be on a deck this much over where it was a distance away; not if that is `NaN`. */
function withinGrade(climbM: number, distanceM: number, slackM = MIN_UNDERPASS_M): boolean {
  return Math.abs(climbM) <= Math.max(slackM, MAX_DECK_GRADE * distanceM + DECK_GRADE_SLACK_M);
}

/**
 * The ground along a walking graph's nodes and edges.
 * A non-bridge node is at the terrain.
 * A bridge takes no height from the terrain below it (a river reads down to -15 m):
 * in each maximal chain of `bridge` edges, the nodes that also touch a non-bridge edge are its ends and get the terrain,
 * and every other node of the chain gets a height linear in walked distance between the two ends that bracket it
 * (its nearest end on each side, found without walking through another end),
 * or the nearest end's height when the chain has only one known end (it is cut by the graph's border).
 * With `decks`, a node on one is at the deck's surveyed height instead, when stairs or an elevator lead to it,
 * or the path could climb there from its nearest end, or from another node on a deck (see `followDecks`),
 * and the rest of the chain is linear between those and the ends.
 * A chain with no end on known terrain, and a node whose terrain is unknown, are `NaN`.
 * Tunnel, covered, and indoor edges are always shaded, so their height is never used (they get the terrain's, as any edge).
 *
 * The nodes and edges present at construction are the ones the chains are made of:
 * build it after `addEndpoints` (`walkGroundFor` does when the graph has grown).
 * A node or edge added since throws a `RangeError`, since the terrain under a bridge's new node would be wrong.
 * An edge's profile is made the first time it is asked for.
 */
export class WalkGround {
  /** Heights of the nodes of bridges and their approaches. */
  private readonly bridgeNodes = new Map<number, number>();
  /** Edges between nodes on decks, or from one down to the ground, `bridge` or not. */
  private readonly onDeckEdges = new Set<number>();
  private readonly profiles = new Map<number, EdgeProfile>();
  readonly nodeCount: number;
  readonly edgeCount: number;

  constructor(
    private readonly graph: WalkGraph,
    private readonly terrain: TerrainField,
    readonly decks: DeckData | null = null,
  ) {
    this.nodeCount = graph.nodeX.length;
    this.edgeCount = graph.edgeA.length;
    this.interpolateBridges();
  }

  /** The ground at a node, `NaN` where unknown. */
  nodeHeightM(node: number): number {
    this.checkNode(node);
    const bridge = this.bridgeNodes.get(node);
    return bridge === undefined ? this.terrainAt(node) : bridge;
  }

  /** The ground along an edge from its node `a` to its node `b`, made on the first call. */
  profile(edge: number): EdgeProfile {
    if (!(edge >= 0 && edge < this.edgeCount)) {
      throw new RangeError(`edge ${edge} is not one of the ${this.edgeCount} this WalkGround was built with (use walkGroundFor after addEndpoints)`);
    }
    let profile = this.profiles.get(edge);
    if (profile === undefined) {
      const flags = this.graph.edgeFlags[edge] ?? 0;
      profile = (flags & WALK_FLAGS.bridge) !== 0 || this.onDeckEdges.has(edge) ? this.bridgeProfile(edge) : this.terrainProfile(edge);
      this.profiles.set(edge, profile);
    }
    return profile;
  }

  /** The lowest known height of any bridge among `edges`, or `Infinity` without one. */
  lowestDeckM(edges: readonly number[]): number {
    let lowestM = Infinity;
    for (const edge of edges) {
      if (this.isBridge(edge)) {
        // Linear in between.
        for (const heightM of this.profile(edge).heightM) {
          lowestM = heightM < lowestM ? heightM : lowestM;
        }
      }
    }
    return lowestM;
  }

  private checkNode(node: number): void {
    if (!(node >= 0 && node < this.nodeCount)) {
      throw new RangeError(`node ${node} is not one of the ${this.nodeCount} this WalkGround was built with (use walkGroundFor after addEndpoints)`);
    }
  }

  private terrainAt(node: number): number {
    return this.terrain.groundAt(this.graph.nodeX[node] ?? 0, this.graph.nodeY[node] ?? 0);
  }

  private isBridge(edge: number): boolean {
    return ((this.graph.edgeFlags[edge] ?? 0) & WALK_FLAGS.bridge) !== 0;
  }

  /** Whether a node of a bridge chain also touches an edge that isn't a bridge. */
  private isEnd(node: number): boolean {
    return (this.graph.adjacency[node] ?? []).some((e) => !this.isBridge(e));
  }

  private isStairs(edge: number): boolean {
    const kind = (this.graph.edgeFlags[edge] ?? 0) & KIND_MASK;
    return kind === WALK_KINDS.steps || kind === WALK_KINDS.elevator;
  }

  /**
   * Whether stairs or an elevator lead to a node of a bridge, so the terrain there can be far below it.
   * Not the foot of stairs that are mapped as `bridge` themselves.
   */
  private reachedByStairs(node: number): boolean {
    return this.onBridge(node) && (this.graph.adjacency[node] ?? []).some((e) => this.isStairs(e));
  }

  /** {@link deckOver} a node. */
  private deckHeight(node: number, nearM: number, distanceM: number, onBridge: boolean, slackM = MIN_UNDERPASS_M): number {
    return this.deckOver(this.graph.nodeX[node] ?? 0, this.graph.nodeY[node] ?? 0, nearM, distanceM, onBridge, slackM);
  }

  /**
   * The height of the deck a path is on at a grid point, `NaN` for none, when it was at `nearM` this far away:
   * for a path `onBridge`, any footbridge there, whose height may only be a guess, and else a deck within its grade or `slackM`.
   * Of several, the nearest in height.
   */
  private deckOver(X: number, Y: number, nearM: number, distanceM: number, onBridge: boolean, slackM: number): number {
    let bestM = NaN;
    let bestFoot = false;
    for (const { kind, topM } of this.decks === null ? [] : decksAt(this.decks, gridToLng(X), gridToLat(Y))) {
      const foot = onBridge && kind === "foot";
      if ((foot || withinGrade(topM - nearM, distanceM, slackM))
        && (Number.isNaN(bestM) || (foot === bestFoot ? Math.abs(topM - nearM) < Math.abs(bestM - nearM) : foot))) {
        bestM = topM;
        bestFoot = foot;
      }
    }
    return bestM;
  }

  /** Whether a node is on a bridge by more than stairs. */
  private onBridge(node: number): boolean {
    return (this.graph.adjacency[node] ?? []).some((e) => this.isBridge(e) && !this.isStairs(e));
  }

  private interpolateBridges(): void {
    const { graph } = this;
    const nodes = new Set<number>();
    for (let e = 0; e < this.edgeCount; e++) {
      if (this.isBridge(e)) {
        nodes.add(graph.edgeA[e] ?? 0);
        nodes.add(graph.edgeB[e] ?? 0);
      }
    }
    /** Nodes known to be on a deck. */
    const onDeck: number[] = [];
    for (const node of nodes) {
      const groundM = this.terrainAt(node);
      // Stairs can climb to any deck: the lowest there, so the nearest from far below.
      const deckM = this.reachedByStairs(node)
        ? this.deckHeight(node, -1000, Infinity, true)
        : this.isEnd(node) ? this.deckHeight(node, groundM, 0, this.onBridge(node)) : NaN;
      if (!Number.isNaN(deckM)) {
        this.bridgeNodes.set(node, deckM);
        onDeck.push(node);
      } else if (this.isEnd(node)) {
        this.bridgeNodes.set(node, groundM);
      }
    }
    if (this.decks !== null) {
      const found: Array<[number, number]> = [];
      for (const [node, [first]] of this.nearestKnown()) {
        if (first !== undefined && !this.bridgeNodes.has(node)) {
          found.push([node, this.deckHeight(node, this.bridgeNodes.get(first.end) as number, first.distanceM, this.onBridge(node))]);
        }
      }
      for (const [node, deckM] of found) {
        if (!Number.isNaN(deckM)) {
          this.bridgeNodes.set(node, deckM);
          onDeck.push(node);
        }
      }
      this.followDecks(onDeck);
      // Less sure, so not followed on to other nodes.
      for (const node of nodes) {
        this.raiseOntoDeck(node);
      }
    }
    const nearest = this.nearestKnown();
    for (const node of nodes) {
      if (this.bridgeNodes.has(node)) {
        continue;
      }
      const [first, second] = nearest.get(node) ?? [];
      if (first === undefined) {
        this.bridgeNodes.set(node, NaN);
        continue;
      }
      const h1 = this.bridgeNodes.get(first.end) as number;
      if (second === undefined || first.distanceM + second.distanceM === 0) {
        this.bridgeNodes.set(node, h1);
      } else {
        const h2 = this.bridgeNodes.get(second.end) as number;
        this.bridgeNodes.set(node, (h1 * second.distanceM + h2 * first.distanceM) / (first.distanceM + second.distanceM));
      }
      this.raiseOntoDeck(node);
    }
  }

  /** Put a bridge's node of known height on a deck up to {@link MAX_BRIDGE_RISE_M} over it. */
  private raiseOntoDeck(node: number): void {
    const heightM = this.bridgeNodes.get(node);
    if (heightM !== undefined && this.onBridge(node)) {
      const deckM = this.deckHeight(node, heightM, 0, true, MAX_BRIDGE_RISE_M);
      if (deckM > heightM) {
        this.bridgeNodes.set(node, deckM);
      }
    }
  }

  /**
   * Put on their decks all the nodes a walk from those in `onDeck` reaches without leaving the decks or taking stairs,
   * among them a bridge's ends and the approaches past them that aren't mapped as `bridge`.
   * A deck's data stops where it meets the ground, so this never goes on to the street beneath.
   * It goes on over gaps in the data only along a bridge.
   */
  private followDecks(onDeck: number[]): void {
    const { graph } = this;
    const reached = new Set(onDeck);
    // The last deck's height, and the distance walked since, over a gap.
    const pending = onDeck.map((node) => ({ node, heightM: this.bridgeNodes.get(node) as number, gapM: 0 }));
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      const { node, heightM, gapM } = next;
      for (const e of graph.adjacency[node] ?? []) {
        if (this.isStairs(e) || ((graph.edgeFlags[e] ?? 0) & WALK_FLAGS.tunnel) !== 0) {
          continue;
        }
        const other = (graph.edgeA[e] ?? 0) === node ? (graph.edgeB[e] ?? 0) : (graph.edgeA[e] ?? 0);
        const lengthM = gapM + (graph.edgeLengthM[e] ?? 0);
        const deckM = this.deckHeight(other, heightM, lengthM, false);
        if (!Number.isNaN(deckM)) {
          this.onDeckEdges.add(e);
          if (!reached.has(other)) {
            reached.add(other);
            this.bridgeNodes.set(other, deckM);
            pending.push({ node: other, heightM: deckM, gapM: 0 });
          }
        } else if (this.isBridge(e) && !this.isEnd(other)) {
          if (!reached.has(other)) {
            reached.add(other);
            pending.push({ node: other, heightM, gapM: lengthM });
          }
        } else if (gapM === 0 && this.bareGround(other) && withinGrade(this.terrainAt(other) - heightM, lengthM)) {
          // Down the last of a ramp to the ground.
          this.onDeckEdges.add(e);
        }
      }
    }
  }

  /** Whether there is no deck over a node. */
  private bareGround(node: number): boolean {
    return this.decks === null || decksAt(this.decks, gridToLng(this.graph.nodeX[node] ?? 0), gridToLat(this.graph.nodeY[node] ?? 0)).length === 0;
  }

  /** Per node of a bridge chain, its two nearest nodes of known height, nearest first, with the walked distance to each. */
  private nearestKnown(): Map<number, Array<{ end: number; distanceM: number }>> {
    const nearest = new Map<number, Array<{ end: number; distanceM: number }>>();
    for (const [node, height] of this.bridgeNodes) {
      if (Number.isNaN(height)) {
        continue;
      }
      for (const [reached, distanceM] of this.bridgeDistances(node)) {
        let list = nearest.get(reached);
        if (list === undefined) {
          list = [];
          nearest.set(reached, list);
        }
        list.push({ end: node, distanceM });
      }
    }
    for (const list of nearest.values()) {
      list.sort((a, b) => a.distanceM - b.distanceM);
    }
    return nearest;
  }

  /**
   * Walked meters from the end `source` to every node it reaches along bridge edges only,
   * stopping at the other ends (they are reached, but not passed),
   * so each end gives its own stretch of the chain and a node's two nearest ends are the two that bracket it.
   */
  private bridgeDistances(source: number): Map<number, number> {
    const { graph } = this;
    const distances = new Map<number, number>([[source, 0]]);
    const done = new Set<number>();
    const heap: Array<[number, number]> = [[0, source]];
    while (heap.length > 0) {
      const [d, node] = popMin(heap);
      if (done.has(node)) {
        continue;
      }
      done.add(node);
      // Another end with known ground is as far as `source` reaches that way: past it is that end's own stretch.
      if (node !== source && Number.isFinite(this.bridgeNodes.get(node))) {
        continue;
      }
      for (const e of graph.adjacency[node] ?? []) {
        if (!this.isBridge(e)) {
          continue;
        }
        const other = (graph.edgeA[e] ?? 0) === node ? (graph.edgeB[e] ?? 0) : (graph.edgeA[e] ?? 0);
        const next = d + (graph.edgeLengthM[e] ?? 0);
        if (next < (distances.get(other) ?? Infinity)) {
          distances.set(other, next);
          push(heap, [next, other]);
        }
      }
    }
    return distances;
  }

  private bridgeProfile(edge: number): EdgeProfile {
    const lengthM = this.graph.edgeLengthM[edge] ?? 0;
    const a = this.nodeHeightM(this.graph.edgeA[edge] ?? 0);
    const b = this.nodeHeightM(this.graph.edgeB[edge] ?? 0);
    const heights = Number.isNaN(a) || Number.isNaN(b) ? [NaN, NaN] : [a, b];
    const straight = { distanceM: Float32Array.of(0, lengthM), heightM: Float32Array.from(heights) };
    if (this.decks === null || Number.isNaN(heights[0])) {
      return straight;
    }
    // A deck rises between its ends: follow it wherever the path could have climbed to it from the nearer end.
    const points = this.graph.edgeGeometry[edge] ?? [];
    let units = 0;
    for (let i = 2; i < points.length; i += 2) {
      units += Math.hypot((points[i] ?? 0) - (points[i - 2] ?? 0), (points[i + 1] ?? 0) - (points[i - 1] ?? 0));
    }
    const distanceM = [0];
    const heightM = [a];
    let followed = false;
    let before = 0;
    for (let i = 2; i < points.length; i += 2) {
      const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = [points[i - 2], points[i - 1], points[i], points[i + 1]];
      const segmentM = units === 0 ? 0 : (Math.hypot(x1 - x0, y1 - y0) / units) * lengthM;
      const count = Math.ceil(segmentM / DECK_SAMPLE_M);
      for (let k = 0; k < count; k++) {
        const w = (k + 0.5) / count;
        const d = before + w * segmentM;
        const straightM = a + ((b - a) * d) / lengthM;
        const deckM = this.deckOver(x0 + w * (x1 - x0), y0 + w * (y1 - y0), straightM, Math.min(d, lengthM - d),
          !this.isStairs(edge), this.isBridge(edge) && !this.isStairs(edge) ? MAX_BRIDGE_RISE_M : MIN_UNDERPASS_M);
        const onDeck = !Number.isNaN(deckM);
        followed ||= onDeck;
        distanceM.push(d);
        heightM.push(onDeck ? deckM : straightM);
      }
      before += segmentM;
    }
    distanceM.push(lengthM);
    heightM.push(b);
    return followed ? { distanceM: Float32Array.from(distanceM), heightM: Float32Array.from(heightM) } : straight;
  }

  /**
   * Add the samples strictly between `t0` and `t1` (heights `h0` and `h1`) of the segment `a`-`b`, which begins `units` along its edge,
   * until the midpoint is within {@link SAMPLE_TOLERANCE_M} of the chord.
   */
  private refine(
    ax: number,
    ay: number,
    bx: number,
    by: number,
    units: number,
    segment: number,
    t0: number,
    t1: number,
    h0: number,
    h1: number,
    depth: number,
    sampleU: number[],
    sampleH: number[],
  ): void {
    const t = (t0 + t1) / 2;
    const h = this.terrain.groundAt(ax + (bx - ax) * t, ay + (by - ay) * t);
    if (depth >= MAX_REFINE_DEPTH || Math.abs(h - (h0 + h1) / 2) <= SAMPLE_TOLERANCE_M) {
      return;
    }
    this.refine(ax, ay, bx, by, units, segment, t0, t, h0, h, depth + 1, sampleU, sampleH);
    sampleU.push(units + segment * t);
    sampleH.push(h);
    this.refine(ax, ay, bx, by, units, segment, t, t1, h, h1, depth + 1, sampleU, sampleH);
  }

  /**
   * The terrain along the edge, cut down to breakpoints that keep it within {@link PROFILE_TOLERANCE_M}.
   * Sampled at the polyline's vertices and at every point where it crosses a cell column or row line:
   * between two of them it stays inside one cell, where the bilinear ground is a quadratic of the distance
   * (exactly linear only along a cell's own column or row lines, since the `col * row` term is the curvature).
   * So crossings alone aren't enough: each piece's midpoint is sampled too, and the piece is split again where the midpoint
   * strays more than {@link SAMPLE_TOLERANCE_M} from the chord (for a parabola the midpoint is its farthest point,
   * and halving a piece cuts the deviation to a quarter).
   * Douglas-Peucker then cuts the samples down with the rest of the tolerance, so the whole is within it,
   * apart from the `GROUND_FLOOR_M` clamp, which only bends the ground over water.
   */
  private terrainProfile(edge: number): EdgeProfile {
    const { graph } = this;
    const geometry = graph.edgeGeometry[edge] ?? [];
    const lengthM = graph.edgeLengthM[edge] ?? 0;
    const sampleU: number[] = [];
    const sampleH: number[] = [];
    let units = 0;
    for (let i = 2; i < geometry.length; i += 2) {
      const ax = geometry[i - 2] as number;
      const ay = geometry[i - 1] as number;
      const bx = geometry[i] as number;
      const by = geometry[i + 1] as number;
      const segment = Math.hypot(bx - ax, by - ay);
      // Where the segment crosses a cell column or row line, in order, between its two vertices.
      // The two sets of crossings are each in order already, so they are merged as they are sampled.
      const columns = crossings(ax, bx);
      const rows = crossings(ay, by);
      let column = columns.first;
      let row = rows.first;
      let previous = 0;
      let previousH = this.terrain.groundAt(ax, ay);
      if (i === 2) {
        sampleU.push(0);
        sampleH.push(previousH);
      }
      while (previous < 1) {
        const columnT = column === columns.end ? 1 : (column * CELL_UNITS - ax) / (bx - ax);
        const rowT = row === rows.end ? 1 : (row * CELL_UNITS - ay) / (by - ay);
        const t = Math.min(columnT, rowT, 1);
        if (columnT === t && column !== columns.end) {
          column += columns.step;
        }
        if (rowT === t && row !== rows.end) {
          row += rows.step;
        }
        if (t <= previous) {
          continue;
        }
        const h = this.terrain.groundAt(ax + (bx - ax) * t, ay + (by - ay) * t);
        this.refine(ax, ay, bx, by, units, segment, previous, t, previousH, h, 0, sampleU, sampleH);
        sampleU.push(units + segment * t);
        sampleH.push(h);
        previous = t;
        previousH = h;
      }
      units += segment;
    }
    if (geometry.length < 4) {
      sampleU.push(0, 0);
      sampleH.push(...[0, 0].map(() => this.terrain.groundAt(geometry[0] ?? 0, geometry[1] ?? 0)));
    }
    if (sampleH.some(Number.isNaN)) {
      return { distanceM: Float32Array.of(0, lengthM), heightM: Float32Array.of(NaN, NaN) };
    }
    const distance = Float64Array.from(sampleU, (u) => (units > 0 ? (lengthM * u) / units : 0));
    const height = Float64Array.from(sampleH);
    const kept = simplify(distance, height, PROFILE_TOLERANCE_M - SAMPLE_TOLERANCE_M);
    return {
      distanceM: Float32Array.from(kept, (i) => distance[i] as number),
      heightM: Float32Array.from(kept, (i) => height[i] as number),
    };
  }
}

/** The cell lines strictly between two grid coordinates, in the order met from `from`: `first`, `first + step`, up to but not `end`. */
function crossings(from: number, to: number): { first: number; end: number; step: 1 | -1 } {
  const lowest = Math.floor(Math.min(from, to) / CELL_UNITS) + 1;
  const beyond = Math.max(lowest, Math.ceil(Math.max(from, to) / CELL_UNITS));
  return from <= to ? { first: lowest, end: beyond, step: 1 } : { first: beyond - 1, end: lowest - 1, step: -1 };
}

/** Indices of the points Douglas-Peucker keeps so the others are within `tolerance` of the line through their neighbors. */
function simplify(x: Float64Array, y: Float64Array, tolerance: number): number[] {
  const last = x.length - 1;
  if (last <= 1) {
    return last === 1 ? [0, 1] : [0];
  }
  const keep = new Uint8Array(x.length);
  keep[0] = 1;
  keep[last] = 1;
  const stack: Array<[number, number]> = [[0, last]];
  while (stack.length > 0) {
    const [lo, hi] = stack.pop() as [number, number];
    let worst = -1;
    let worstDeviation = tolerance;
    const span = (x[hi] as number) - (x[lo] as number);
    for (let i = lo + 1; i < hi; i++) {
      const t = span > 0 ? ((x[i] as number) - (x[lo] as number)) / span : 0;
      const line = (y[lo] as number) * (1 - t) + (y[hi] as number) * t;
      const deviation = Math.abs((y[i] as number) - line);
      if (deviation > worstDeviation) {
        worstDeviation = deviation;
        worst = i;
      }
    }
    if (worst >= 0) {
      keep[worst] = 1;
      stack.push([lo, worst], [worst, hi]);
    }
  }
  return Array.from(keep.keys()).filter((i) => keep[i] === 1);
}

/** A binary min-heap of `[priority, value]` pairs, ordered by priority. */
function push(heap: Array<[number, number]>, item: [number, number]): void {
  heap.push(item);
  let i = heap.length - 1;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if ((heap[parent] as [number, number])[0] <= item[0]) {
      break;
    }
    heap[i] = heap[parent] as [number, number];
    i = parent;
  }
  heap[i] = item;
}

function popMin(heap: Array<[number, number]>): [number, number] {
  const top = heap[0] as [number, number];
  const lastItem = heap.pop() as [number, number];
  if (heap.length > 0) {
    let i = 0;
    for (;;) {
      let child = 2 * i + 1;
      if (child >= heap.length) {
        break;
      }
      if (child + 1 < heap.length && (heap[child + 1] as [number, number])[0] < (heap[child] as [number, number])[0]) {
        child++;
      }
      if ((heap[child] as [number, number])[0] >= lastItem[0]) {
        break;
      }
      heap[i] = heap[child] as [number, number];
      i = child;
    }
    heap[i] = lastItem;
  }
  return top;
}

/**
 * The nodes of every bridge chain that any of `edges` is part of (see {@link WalkGround}), ends included:
 * the ground of those edges is known only with the terrain under all of these.
 */
export function bridgeChainNodes(graph: WalkGraph, edges: readonly number[]): number[] {
  const isBridge = (edge: number): boolean => ((graph.edgeFlags[edge] ?? 0) & WALK_FLAGS.bridge) !== 0;
  const nodes = new Set<number>();
  for (const edge of edges) {
    if (isBridge(edge)) {
      nodes.add(graph.edgeA[edge] ?? 0).add(graph.edgeB[edge] ?? 0);
    }
  }
  // Nodes added while iterating are visited too.
  for (const node of nodes) {
    for (const edge of graph.adjacency[node] ?? []) {
      if (isBridge(edge)) {
        nodes.add(graph.edgeA[edge] ?? 0).add(graph.edgeB[edge] ?? 0);
      }
    }
  }
  return [...nodes];
}

const walkGroundCache = new WeakMap<WalkGraph, WeakMap<TerrainField, WalkGround>>();

/**
 * The ground along `graph` for `terrain` and `decks`, kept per graph and terrain field,
 * made again when nodes or edges were added since (as `addEndpoints` does).
 */
export function walkGroundFor(graph: WalkGraph, terrain: TerrainField, decks: DeckData | null = null): WalkGround {
  let byTerrain = walkGroundCache.get(graph);
  if (byTerrain === undefined) {
    byTerrain = new WeakMap();
    walkGroundCache.set(graph, byTerrain);
  }
  let ground = byTerrain.get(terrain);
  if (ground === undefined || ground.nodeCount !== graph.nodeX.length || ground.edgeCount !== graph.edgeA.length || ground.decks !== decks) {
    ground = new WalkGround(graph, terrain, decks);
    byTerrain.set(terrain, ground);
  }
  return ground;
}
