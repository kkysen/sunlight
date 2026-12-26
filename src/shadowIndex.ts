import Flatbush from "flatbush";
import { BoxGrid } from "./boxGrid";
import type { Building } from "./buildings";
import { deckOutline, type Deck } from "./decks";
import { buildingBaseReader, PROFILE_TOLERANCE_M } from "./ground";
import { createProjection, type LocalProjection, type MetricPoint } from "./projection";
import {
  buildingShadows,
  DeckShadow,
  DEFAULT_MAX_SHADOW_LENGTH_M,
  HEADROOM_M,
  isSunUp,
  projectionFor,
  shadowDirection,
  SweptShadow,
  WallShadow,
  widenFrameBox,
  type BuildingShadow,
  type CastShadow,
  type FootprintCache,
  type MetricRing,
  type ShadowOptions,
  type ShadowPiece,
} from "./shadow";
import type { ShedPolygon } from "./sheds";
import type { SunPosition } from "./sun";
import { TerrainShadow } from "./terrainShadow";
import type { Ground, GridBox, TerrainField } from "./terrainTiles";
import { crownFound, crownInterval, treeShadowInterval, treeShadows, type Crown, type TreeShadow } from "./treeShadow";
import type { Tree } from "./treeTiles";
import { latToGrid, lngToGrid } from "./walkGraph";

/** A straight stretch of path between two `[lng, lat]` points. */
export interface Segment {
  from: [lng: number, lat: number];
  to: [lng: number, lat: number];
}

/**
 * Per-building shadows for one sun position, indexed for fast segment queries.
 * Build it once per sun position with {@link createShadowIndex}, then query many segments.
 */
export interface ShadowIndex {
  /** True when the sun is at or below the horizon: everything is in shade. */
  readonly allShade: boolean;
  readonly projection: LocalProjection;
  readonly shadows: readonly BuildingShadow[];
  /** Unit vector along the shadows, away from the sun: the first axis of the frame `tree` and `treeGrid` use. */
  readonly along: readonly [x: number, y: number];
  /**
   * Static R-tree over the shadows' bounding boxes in a frame turned to `along` (see `frameIndex`);
   * absent when there are no shadows.
   */
  readonly tree: Flatbush | null;
  /** Tree shadows, which block only part of the sun. */
  readonly treeShadows: readonly TreeShadow[];
  /** Grid over the tree shadows' bounding boxes in the same frame; absent when there are none. */
  readonly treeGrid: BoxGrid | null;
  /** What queries with heights need, for an index made with `terrain` (see {@link ShadowIndexOptions}); else null. */
  readonly relief: Relief | null;
}

/** What an index on uneven ground keeps for its queries (see {@link shadedFractionBetween}). */
export interface Relief {
  /** Tangent of the sun's altitude. */
  tanAltitude: number;
  maxShadowLengthM: number;
  /** Per tree shadow, in the same order, its crown, or null for a tree on unknown ground (tested as on flat ground). */
  crowns: ReadonlyArray<Crown | null>;
  /** The terrain's own shadow, or null to leave it out. */
  ground: TerrainShadow | null;
}

/** The ground shadows fall on, for an index in 3D. */
export interface IndexTerrain {
  ground: Ground;
  /**
   * The lowest ground of any stretch that will be queried, in meters, such as the lowest terrain of a route's whole area:
   * it bounds how far a shadow can reach, which keeps the boxes short where the ground below is higher.
   */
  floorM: number;
  /**
   * The lowest bridge among those stretches, which may be lower than the terrain around it (its height is taken from its ends);
   * absent when there is none. `floorM` is no higher.
   */
  deckM?: number;
  /** The terrain to cast its own shadow, for loaded tiles; absent to leave it out. */
  caster?: TerrainField;
}

export interface ShadowIndexOptions extends ShadowOptions {
  /** Trees to add, and the date that sets their leaves. */
  trees?: { trees: readonly Tree[]; date: Date };
  /** Sidewalk shed bands, in shade whatever the sun does (see `src/sheds.ts`). */
  sheds?: readonly ShedPolygon[];
  /** The decks of viaducts and bridges. They shade only stretches of known height, so only with `terrain`. */
  decks?: readonly Deck[];
  /** Footprints to reuse and keep, for indexing several suns over the same buildings (see `FootprintCache`). */
  footprints?: FootprintCache;
  /**
   * The ground, to cast shadows in 3D: each building's roof stands at its base (the mean ground at its outer ring's corners)
   * plus its height, and each tree on the ground at its trunk.
   * A building or tree whose ground isn't known casts its flat shadow, as without this.
   */
  terrain?: IndexTerrain;
}

/** A shed band as a shadow: one piece, the band itself. */
function shedShadow(polygon: ShedPolygon, projection: LocalProjection): BuildingShadow {
  const rings = polygon.map((ring) => ring.map(([lng, lat]) => projection.project(lng, lat)));
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of rings[0] ?? []) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  const box = { minX, minY, maxX, maxY };
  return { pieces: [{ rings, ...box }], ...box };
}

/**
 * Static R-tree over the shadows' bounding boxes in the frame whose first axis runs along the shadows
 * (`along`) and whose second runs across them.
 * A building's shadow there is a box no wider than the building,
 * where its box in local meters, with a low sun on a diagonal, covers whole blocks
 * and so passes hundreds of swept walls to every segment query.
 */
function frameIndex(shadows: readonly BuildingShadow[], along: readonly [number, number]): Flatbush | null {
  if (shadows.length === 0) {
    return null;
  }
  const [ux, uy] = along;
  const index = new Flatbush(shadows.length);
  const box = new Float64Array(4);
  for (const shadow of shadows) {
    box[0] = Infinity;
    box[1] = Infinity;
    box[2] = -Infinity;
    box[3] = -Infinity;
    if (shadow instanceof SweptShadow || shadow instanceof WallShadow) {
      // Without sweeping its walls, which most queries never need.
      shadow.frameBox(ux, uy, box);
    } else {
      for (const piece of shadow.pieces) {
        for (const [x, y] of piece.rings[0] ?? []) {
          widenFrameBox(box, x, y, ux, uy);
        }
      }
    }
    index.add(box[0] as number, box[1] as number, box[2] as number, box[3] as number);
  }
  index.finish();
  return index;
}

/**
 * Grid over the tree shadows' bounding boxes in the frame turned along the shadows:
 * their flat polygons', or with `terrain`, everything the trees' `crowns` (in the same order) can shade.
 */
function treeIndex(
  trees: readonly TreeShadow[],
  along: readonly [number, number],
  relief: { crowns: ReadonlyArray<Crown | null>; floorM: number; tanAltitude: number; maxShadowLengthM: number } | null,
): BoxGrid | null {
  if (trees.length === 0) {
    return null;
  }
  const boxes = new Float64Array(4 * trees.length);
  for (let i = 0; i < trees.length; i++) {
    const tree = trees[i] as TreeShadow;
    boxes[4 * i] = tree.u - tree.along;
    boxes[4 * i + 1] = tree.v - tree.across;
    boxes[4 * i + 2] = tree.u + tree.along;
    boxes[4 * i + 3] = tree.v + tree.across;
    const crown = relief?.crowns[i] ?? null;
    if (relief !== null && crown !== null) {
      widenToCrown(boxes, 4 * i, crown, relief.floorM, along, relief.tanAltitude, relief.maxShadowLengthM);
    }
  }
  return new BoxGrid(boxes);
}

/** Index the shadows cast by `buildings` (and trees) for the given sun, for use with {@link shadedFraction}. */
export function createShadowIndex(
  buildings: readonly Building[],
  sun: SunPosition,
  options: ShadowIndexOptions = {},
): ShadowIndex {
  const firstTree = options.trees?.trees[0];
  const projection = buildings.length === 0 && options.reference === undefined && firstTree !== undefined
    ? createProjection(firstTree.lng, firstTree.lat)
    : projectionFor(buildings, options);
  if (!isSunUp(sun)) {
    return { allShade: true, projection, shadows: [], along: [0, 1], tree: null, treeShadows: [], treeGrid: null, relief: null };
  }
  const along = shadowDirection(sun);
  const terrain = options.terrain;
  const maxShadowLengthM = options.maxShadowLengthM ?? DEFAULT_MAX_SHADOW_LENGTH_M;
  const tanAltitude = Math.tan((sun.altitudeDeg * Math.PI) / 180);
  const cast = terrain === undefined ? undefined : castOnTerrain(terrain, projection, along, tanAltitude, maxShadowLengthM);
  // A shed shades the sidewalk under it the same way a building's shadow does.
  const shadows = [
    ...(buildingShadows(buildings, projection, sun, options.maxShadowLengthM, options.footprints, cast) ?? []),
    ...(options.sheds ?? []).map((polygon) => shedShadow(polygon, projection)),
    ...(terrain === undefined ? [] : (options.decks ?? []).map((deck) => {
      const lengthM = Math.min(maxShadowLengthM, Math.max(0, deck.topM - terrain.floorM) / tanAltitude);
      return new DeckShadow(deckOutline(deck, projection), deck.bottomM, deck.topM, lengthM, ...along);
    })),
  ];
  const treeList = options.trees?.trees ?? [];
  const trees = options.trees === undefined
    ? []
    : treeShadows(options.trees.trees, projection, sun, options.trees.date, options.maxShadowLengthM);
  if (terrain === undefined) {
    return {
      allShade: false,
      projection,
      shadows,
      along,
      tree: frameIndex(shadows, along),
      treeShadows: trees,
      treeGrid: treeIndex(trees, along, null),
      relief: null,
    };
  }
  const known = crownsFor(terrain.ground, projection);
  const crowns = treeList.map((tree) => {
    let crown = known.get(tree);
    if (crown === undefined) {
      crown = crownOf(tree, terrain.ground, projection);
      known.set(tree, crown);
    }
    return crown;
  });
  return {
    allShade: false,
    projection,
    shadows,
    along,
    tree: frameIndex(shadows, along),
    treeShadows: trees,
    treeGrid: treeIndex(trees, along, { crowns, floorM: terrain.floorM, tanAltitude, maxShadowLengthM }),
    relief: {
      tanAltitude,
      maxShadowLengthM,
      crowns,
      ground: terrain.caster === undefined ? null : new TerrainShadow(terrain.caster, sun, maxShadowLengthM, projection),
    },
  };
}

/** The world grid box (zoom 31) of a box in a projection's local meters. */
function gridBox(projection: LocalProjection, minX: number, minY: number, maxX: number, maxY: number): GridBox {
  const [west, north] = projection.unproject(minX, maxY);
  const [east, south] = projection.unproject(maxX, minY);
  // Grid Y grows southward.
  return { minX: lngToGrid(west), minY: latToGrid(north), maxX: lngToGrid(east), maxY: latToGrid(south) };
}

/**
 * The lowest ground a shadow from the box `minX` to `maxY` (local meters), reaching up to `reachM` along `(dx, dy)`, can fall on:
 * the terrain's lower bound over the box swept that far (`lowestIn`), less {@link PROFILE_TOLERANCE_M} (a walk's ground is linear between breakpoints
 * within that of the terrain) or the lowest bridge's deck, but never below `floorM`, the lowest ground any stretch queried has.
 * A point it shades is no farther than `reachM` (which assumes `floorM`), so it is inside that swept box, on ground this low or higher.
 */
function lowestGround(
  terrain: IndexTerrain,
  projection: LocalProjection,
  box: { minX: number; minY: number; maxX: number; maxY: number },
  dx: number,
  dy: number,
  reachM: number,
): number {
  const lowM = terrain.ground.lowestIn(gridBox(
    projection,
    box.minX + Math.min(0, reachM * dx),
    box.minY + Math.min(0, reachM * dy),
    box.maxX + Math.max(0, reachM * dx),
    box.maxY + Math.max(0, reachM * dy),
  ));
  return Number.isNaN(lowM) ? terrain.floorM : Math.max(terrain.floorM, Math.min(lowM - PROFILE_TOLERANCE_M, terrain.deckM ?? Infinity));
}

/**
 * Cast each building's shadow in 3D ({@link WallShadow}), or flat where its base isn't known.
 * Its length bound is the flat shadow's, or how far a ray from the roof falls to the lowest ground it can reach, if longer.
 */
function castOnTerrain(
  terrain: IndexTerrain,
  projection: LocalProjection,
  [dx, dy]: readonly [number, number],
  tanAltitude: number,
  maxShadowLengthM: number,
): CastShadow {
  const baseOf = buildingBaseReader(terrain.ground);
  return (building, footprint, offset) => {
    const flat = new SweptShadow(footprint, offset[0], offset[1]);
    const baseM = baseOf(building);
    if (!Number.isFinite(baseM)) {
      return flat;
    }
    const roofM = baseM + building.heightM;
    const flatLengthM = Math.hypot(offset[0], offset[1]);
    const reachM = Math.min(maxShadowLengthM, (roofM - terrain.floorM) / tanAltitude);
    const lengthM = reachM <= flatLengthM
      ? flatLengthM
      : Math.max(flatLengthM, Math.min(maxShadowLengthM, (roofM - lowestGround(terrain, projection, footprint, dx, dy, reachM)) / tanAltitude));
    return new WallShadow(footprint, flat, roofM, lengthM, dx, dy);
  };
}

/**
 * Each tree's {@link Crown}, per ground and projection origin, since a route's slices share the trees
 * and mostly the origin (as `FootprintCache` does for buildings).
 */
const crownCache = new WeakMap<Ground, Map<string, WeakMap<Tree, Crown | null>>>();

function crownsFor(ground: Ground, projection: LocalProjection): WeakMap<Tree, Crown | null> {
  let byOrigin = crownCache.get(ground);
  if (byOrigin === undefined) {
    byOrigin = new Map();
    crownCache.set(ground, byOrigin);
  }
  const key = `${projection.refLng},${projection.refLat}`;
  let crowns = byOrigin.get(key);
  if (crowns === undefined) {
    crowns = new WeakMap();
    byOrigin.set(key, crowns);
  }
  return crowns;
}

/** A tree's {@link Crown}, or null when the ground at its trunk isn't known or it has no crown to speak of. */
function crownOf(tree: Tree, ground: Ground, projection: LocalProjection): Crown | null {
  const groundM = ground.groundAt(lngToGrid(tree.lng), latToGrid(tree.lat));
  if (!Number.isFinite(groundM) || !(tree.topM > tree.baseM) || !(tree.radiusM > 0)) {
    return null;
  }
  const [x, y] = projection.project(tree.lng, tree.lat);
  return { x, y, groundM, bottomM: groundM + tree.baseM, topM: groundM + tree.topM, radiusM: tree.radiusM };
}

/**
 * Widen the box at `at` in `boxes`, in the frame turned along the shadows, to everything a crown can shade:
 * its radius around the trunk swept along the shadows as far as the top's ray falls to `floorM`.
 * Unlike a building's, it doesn't look for higher ground under the shadow to shorten it:
 * a route has several times more trees than buildings, and a crown's shadow is narrow,
 * so the lookups cost more than the extra queries the longer box lets through.
 */
function widenToCrown(
  boxes: Float64Array,
  at: number,
  crown: Crown,
  floorM: number,
  [ux, uy]: readonly [number, number],
  tanAltitude: number,
  maxShadowLengthM: number,
): void {
  const { x, y, radiusM } = crown;
  const u = x * ux + y * uy;
  const v = y * ux - x * uy;
  const lengthM = Math.max(0, Math.min(maxShadowLengthM, (crown.topM - floorM) / tanAltitude));
  boxes[at] = Math.min(boxes[at] as number, u - radiusM);
  boxes[at + 1] = Math.min(boxes[at + 1] as number, v - radiusM);
  boxes[at + 2] = Math.max(boxes[at + 2] as number, u + radiusM + lengthM);
  boxes[at + 3] = Math.max(boxes[at + 3] as number, v + radiusM);
}

/** Smallest gap between consecutive crossings that is worth testing, as a segment fraction. */
const MIN_PARAMETER_GAP = 1e-12;

/**
 * Slack on the edge parameter, so a segment passing exactly through a polygon vertex
 * is cut by both edges meeting there even when float noise puts the crossing a hair outside `[0, 1]`.
 * Extra cuts are harmless: every stretch is judged by its midpoint.
 */
const EDGE_EPSILON = 1e-9;

/** Even-odd point-in-polygon over all rings (outer ring and holes). */
function insideRings(x: number, y: number, rings: readonly MetricRing[]): boolean {
  let inside = false;
  // Indexed loops rather than `for...of` and destructuring: this runs tens of millions of times per window.
  for (let r = 0; r < rings.length; r++) {
    const ring = rings[r] as MetricRing;
    const last = ring[ring.length - 1];
    if (last === undefined) {
      continue;
    }
    let x0 = last[0];
    let y0 = last[1];
    for (let i = 0; i < ring.length; i++) {
      const current = ring[i] as MetricPoint;
      const x1 = current[0];
      const y1 = current[1];
      if (y0 > y !== y1 > y && x < ((x1 - x0) * (y - y0)) / (y1 - y0) + x0) {
        inside = !inside;
      }
      x0 = x1;
      y0 = y1;
    }
  }
  return inside;
}

/**
 * Least distance, in meters, at which a segment counts as clear of a shadow:
 * far more than float noise and `EDGE_EPSILON`'s slack, so a shadow ruled out that far away
 * is one the full test would have found no stretch in.
 * It is also the float slack the R-tree query adds around the segment's box.
 */
const CLEARANCE_M = 1e-3;

/**
 * Whether both ends of the segment `a`-`b` lie outside the same edge of a convex ring,
 * at least {@link CLEARANCE_M} beyond its line, `winding` being the ring's (see `ShadowPiece.convex`).
 * The ring then lies wholly on the other side of that line, so the segment neither crosses an edge
 * (not even within the slack of `EDGE_EPSILON`) nor has a stretch inside it,
 * and {@link pieceIntervals} would find nothing.
 * With a low sun, a short segment passes the bounding-box test of many long, thin swept walls
 * that it doesn't touch, and this rules them out far more cheaply than cutting the segment by every edge.
 */
function clearOfConvex(ax: number, ay: number, bx: number, by: number, ring: MetricRing, winding: 1 | -1): boolean {
  const last = ring[ring.length - 1];
  if (last === undefined) {
    return false;
  }
  let px = last[0];
  let py = last[1];
  for (let i = 0; i < ring.length; i++) {
    const current = ring[i] as MetricPoint;
    const cx = current[0];
    const cy = current[1];
    const sx = cx - px;
    const sy = cy - py;
    // A point's side is its distance from the edge's line times the edge's length,
    // negative outside the edge (to its right when counterclockwise).
    // `|sx| + |sy|` is at least that length, so the clearance is never less than asked.
    const tolerance = -CLEARANCE_M * (Math.abs(sx) + Math.abs(sy));
    if (winding * (sx * (ay - py) - sy * (ax - px)) < tolerance
        && winding * (sx * (by - py) - sy * (bx - px)) < tolerance) {
      return true;
    }
    px = cx;
    py = cy;
  }
  return false;
}

/**
 * Intervals of the segment's parameter, as starts and ends at the same position in two arrays,
 * the first `count` of which are in use.
 * Shade queries run hundreds of thousands of times per route, so they reuse a few of these
 * instead of allocating an array per interval.
 */
interface Intervals {
  starts: number[];
  ends: number[];
  count: number;
}

function intervals(): Intervals {
  return { starts: [], ends: [], count: 0 };
}

function addInterval(out: Intervals, start: number, end: number): void {
  out.starts[out.count] = start;
  out.ends[out.count] = end;
  out.count++;
}

/**
 * Add to `out` the parameter intervals of the segment `a + t * (b - a)`, t in [0, 1], that lie inside the piece.
 * Holes are respected (even-odd over all rings).
 * The segment is cut at every crossing with a ring edge,
 * and each stretch between crossings is inside or outside as a whole, judged at its midpoint.
 * A stretch running exactly along an edge is a measure-zero tie decided by float noise.
 */
function pieceIntervals(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  piece: ShadowPiece,
  out: Intervals,
): void {
  if (piece.convex !== undefined && clearOfConvex(ax, ay, bx, by, piece.rings[0] ?? [], piece.convex)) {
    return;
  }
  const rx = bx - ax;
  const ry = by - ay;
  // The crossings found, in a buffer reused across calls: this runs millions of times per window.
  const cuts = crossingsBuffer;
  cuts[0] = 0;
  let count = 1;
  const rings = piece.rings;
  for (let r = 0; r < rings.length; r++) {
    const ring = rings[r] as MetricRing;
    const last = ring[ring.length - 1];
    if (last === undefined) {
      continue;
    }
    let px = last[0];
    let py = last[1];
    for (let k = 0; k < ring.length; k++) {
      const current = ring[k] as MetricPoint;
      const cx = current[0];
      const cy = current[1];
      const sx = cx - px;
      const sy = cy - py;
      const denominator = rx * sy - ry * sx;
      if (denominator !== 0) {
        const qx = px - ax;
        const qy = py - ay;
        const t = (qx * sy - qy * sx) / denominator;
        const u = (qx * ry - qy * rx) / denominator;
        if (t > 0 && t < 1 && u >= -EDGE_EPSILON && u <= 1 + EDGE_EPSILON) {
          // Insertion sort, since there are only a few: `Array.prototype.sort` dominated the time.
          let i = count++;
          while (i > 1 && (cuts[i - 1] as number) > t) {
            cuts[i] = cuts[i - 1] as number;
            i--;
          }
          cuts[i] = t;
        }
      }
      px = cx;
      py = cy;
    }
  }
  cuts[count++] = 1;
  for (let i = 0; i + 1 < count; i++) {
    const start = cuts[i] as number;
    const end = cuts[i + 1] as number;
    if (end - start <= MIN_PARAMETER_GAP) {
      continue;
    }
    const mid = (start + end) / 2;
    if (insideRings(ax + mid * rx, ay + mid * ry, piece.rings)) {
      addInterval(out, start, end);
    }
  }
}

/**
 * Add to `out` the parameter intervals of the segment `a + w * (b - a)`, `w` in [0, 1], with its ground linear from `zA` to `zB`,
 * whose ray toward the sun (away from `(dx, dy)`, rising `t` per meter) crosses one of the building's walls below its roof,
 * no more than `maxShadowLengthM` away.
 * With the wall from `p` to `p + e`, the crossing `P(w) - s d = p + u e` has `u` and `s` linear in `w`
 * (a 2 by 2 system whose matrix is the same for every `w`),
 * so the conditions `0 <= u <= 1`, `0 <= s <= maxShadowLengthM`, and `z(w) + s t <= roof` are each linear in `w`,
 * and each wall gives at most one interval.
 * The footprint itself is not included (see {@link pieceIntervals}).
 * With a `bottomM`, only a crossing above it counts: a wall of a deck in the air.
 */
function wallIntervals(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  zA: number,
  zB: number,
  shadow: WallShadow,
  dx: number,
  dy: number,
  t: number,
  maxShadowLengthM: number,
  out: Intervals,
  bottomM = -Infinity,
): void {
  const conditions = bottomM === -Infinity ? 5 : 6;
  const walls = shadow.walls;
  const rx = bx - ax;
  const ry = by - ay;
  const crossRD = rx * dy - ry * dx;
  // The roof's clearance over the ground at `w = 0`, and its change per unit of `w`.
  const room0 = shadow.roofM - zA;
  const room1 = zA - zB;
  for (let i = 0; i < walls.length; i += 4) {
    const ex = walls[i + 2] as number;
    const ey = walls[i + 3] as number;
    const denominator = ex * dy - ey * dx;
    // A wall along the shadows is grazed, never crossed.
    if (denominator === 0) {
      continue;
    }
    const qx = ax - (walls[i] as number);
    const qy = ay - (walls[i + 1] as number);
    const u0 = (qx * dy - qy * dx) / denominator;
    const u1 = crossRD / denominator;
    const s0 = (ex * qy - ey * qx) / denominator;
    const s1 = (ex * ry - ey * rx) / denominator;
    // Each condition as `c0 + c1 w >= 0`, narrowing `[lo, hi]`.
    let lo = 0;
    let hi = 1;
    for (let k = 0; k < conditions; k++) {
      let c0: number;
      let c1: number;
      if (k === 0) {
        c0 = u0;
        c1 = u1;
      } else if (k === 1) {
        c0 = 1 - u0;
        c1 = -u1;
      } else if (k === 2) {
        c0 = s0;
        c1 = s1;
      } else if (k === 3) {
        c0 = maxShadowLengthM - s0;
        c1 = -s1;
      } else if (k === 4) {
        c0 = room0 - s0 * t;
        c1 = room1 - s1 * t;
      } else {
        c0 = zA + s0 * t - bottomM;
        c1 = zB - zA + s1 * t;
      }
      if (c1 > 0) {
        lo = Math.max(lo, -c0 / c1);
      } else if (c1 < 0) {
        hi = Math.min(hi, -c0 / c1);
      } else if (c0 < 0) {
        hi = -1;
      }
      if (lo > hi) {
        break;
      }
    }
    if (hi - lo > MIN_PARAMETER_GAP) {
      addInterval(out, lo, hi);
    }
  }
}

/**
 * Add to `out` the parameter intervals of the segment `a + w * (b - a)`, as in {@link wallIntervals}, whose ray toward the sun meets a deck.
 * Only where the path is below the deck's underside: a walk on a deck isn't shaded by it.
 * The ray meets the underside at `a + w (b - a) - s d` with `s = (bottom - z(w)) / t`, a point linear in `w`,
 * so those intervals are where another segment is inside the deck's outline.
 */
function deckIntervals(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  zA: number,
  zB: number,
  shadow: DeckShadow,
  dx: number,
  dy: number,
  t: number,
  maxShadowLengthM: number,
  out: Intervals,
): void {
  const sA = (shadow.bottomM - zA) / t;
  const sB = (shadow.bottomM - zB) / t;
  // Where the underside is ahead, no farther than the cap. The walls over it are farther still.
  let lo = 0;
  let hi = 1;
  for (let k = 0; k < 2; k++) {
    const c0 = k === 0 ? sA : maxShadowLengthM - sA;
    const c1 = k === 0 ? sB - sA : sA - sB;
    if (c1 > 0) {
      lo = Math.max(lo, -c0 / c1);
    } else if (c1 < 0) {
      hi = Math.min(hi, -c0 / c1);
    } else if (c0 < 0) {
      return;
    }
  }
  if (hi - lo <= MIN_PARAMETER_GAP) {
    return;
  }
  const first = out.count;
  wallIntervals(ax, ay, bx, by, zA, zB, shadow, dx, dy, t, maxShadowLengthM, out, shadow.bottomM);
  const px = ax - sA * dx;
  const py = ay - sA * dy;
  const qx = bx - sB * dx;
  const qy = by - sB * dy;
  const { footprint } = shadow;
  if (Math.max(px, qx) >= footprint.minX && Math.min(px, qx) <= footprint.maxX
    && Math.max(py, qy) >= footprint.minY && Math.min(py, qy) <= footprint.maxY) {
    if (px !== qx || py !== qy) {
      pieceIntervals(px, py, qx, qy, footprint, out);
    } else if (insideRings(px, py, footprint.rings)) {
      addInterval(out, 0, 1);
    }
  }
  clipIntervals(out, first, lo, hi);
}

/** Keep only what is within `[lo, hi]` of the intervals from `first` on, or none of them. */
function clipIntervals(out: Intervals, first: number, lo: number, hi: number, none = false): void {
  let kept = first;
  for (let i = first; !none && i < out.count; i++) {
    const start = Math.max(lo, out.starts[i] as number);
    const end = Math.min(hi, out.ends[i] as number);
    if (end - start > MIN_PARAMETER_GAP) {
      out.starts[kept] = start;
      out.ends[kept] = end;
      kept++;
    }
  }
  out.count = kept;
}

/**
 * Scratch space for {@link pieceIntervals}: 0, the crossings in order, then 1.
 * It grows to the largest ring's edge count plus 2 and never shrinks, which is fine.
 */
const crossingsBuffer: number[] = [];

/** Most intervals {@link mergeIntervals} sorts by insertion, which takes time quadratic in their number. */
const MAX_INSERTION_SORT = 64;

/** Possibly overlapping intervals merged, in place, into disjoint ones in order. */
function mergeIntervals(found: Intervals): void {
  const { starts, ends, count } = found;
  // By start: insertion sort is faster than `Array.prototype.sort` for the few a segment usually has.
  // Any order of equal starts merges the same.
  if (count > MAX_INSERTION_SORT) {
    const pairs = starts.slice(0, count).map((start, i): [number, number] => [start, ends[i] as number]);
    pairs.sort((p, q) => p[0] - q[0]);
    pairs.forEach(([start, end], i) => {
      starts[i] = start;
      ends[i] = end;
    });
  } else {
    for (let i = 1; i < count; i++) {
      const start = starts[i] as number;
      const end = ends[i] as number;
      let j = i;
      while (j > 0 && (starts[j - 1] as number) > start) {
        starts[j] = starts[j - 1] as number;
        ends[j] = ends[j - 1] as number;
        j--;
      }
      starts[j] = start;
      ends[j] = end;
    }
  }
  // Merged intervals are written over the sorted ones, never ahead of the one being read.
  let merged = 0;
  for (let i = 0; i < count; i++) {
    const start = starts[i] as number;
    const end = ends[i] as number;
    if (merged === 0 || start > (ends[merged - 1] as number)) {
      starts[merged] = start;
      ends[merged] = end;
      merged++;
    } else if (end > (ends[merged - 1] as number)) {
      ends[merged - 1] = end;
    }
  }
  found.count = merged;
}

/** Total length covered by a set of possibly overlapping intervals, which it merges. */
function coveredLength(found: Intervals): number {
  mergeIntervals(found);
  let total = 0;
  for (let i = 0; i < found.count; i++) {
    // Summed as `(total + end) - start`, the order this has always added in, so the sum is the same to the bit.
    total = total + (found.ends[i] as number) - (found.starts[i] as number);
  }
  return total;
}

/** Stretches of the segment under trees' shadows, with the share of sun each tree blocks at the same position. */
interface TreeIntervals extends Intervals {
  opacities: number[];
}

/** Scratch space for {@link combinedShade}: 0, 1, and every interval's ends, sorted. */
let cutsBuffer = new Float64Array(64);

/**
 * Shade along the segment, as a fraction of its length, from building shadows and tree shadows:
 * a stretch in a building's shadow counts fully, and elsewhere a stretch under trees counts as
 * the share of sun they block together, `1 - product(1 - opacity)`, so shade never adds past 1.
 */
function combinedShade(buildingIntervals: Intervals, treeIntervals: TreeIntervals): number {
  mergeIntervals(buildingIntervals);
  const covered = buildingIntervals;
  const size = 2 + 2 * (covered.count + treeIntervals.count);
  if (cutsBuffer.length < size) {
    cutsBuffer = new Float64Array(Math.max(size, 2 * cutsBuffer.length));
  }
  let n = 0;
  cutsBuffer[n++] = 0;
  cutsBuffer[n++] = 1;
  for (let i = 0; i < covered.count; i++) {
    cutsBuffer[n++] = covered.starts[i] as number;
    cutsBuffer[n++] = covered.ends[i] as number;
  }
  for (let i = 0; i < treeIntervals.count; i++) {
    cutsBuffer[n++] = treeIntervals.starts[i] as number;
    cutsBuffer[n++] = treeIntervals.ends[i] as number;
  }
  // Numerically, as the comparator sort before did; the cuts hold no NaN or -0 for the orders to differ on.
  const cuts = cutsBuffer.subarray(0, n).sort();
  let shade = 0;
  for (let i = 0; i + 1 < n; i++) {
    const start = cuts[i] as number;
    const end = cuts[i + 1] as number;
    if (end - start <= MIN_PARAMETER_GAP) {
      continue;
    }
    const mid = (start + end) / 2;
    let inBuilding = false;
    for (let j = 0; j < covered.count; j++) {
      if ((covered.starts[j] as number) <= mid && mid <= (covered.ends[j] as number)) {
        inBuilding = true;
        break;
      }
    }
    if (inBuilding) {
      shade += end - start;
      continue;
    }
    let light = 1;
    for (let j = 0; j < treeIntervals.count; j++) {
      if ((treeIntervals.starts[j] as number) <= mid && mid <= (treeIntervals.ends[j] as number)) {
        light *= 1 - (treeIntervals.opacities[j] as number);
      }
    }
    shade += (end - start) * (1 - light);
  }
  return shade;
}

/** The stretches {@link shadedFractionBetween} finds, reused across calls. */
const buildingFound = intervals();
const treeFound: TreeIntervals = { ...intervals(), opacities: [] };

/** Counts a part of a stretch in the terrain's shadow like one in a building's. */
function addGroundPart(from: number, to: number): void {
  addInterval(buildingFound, from, to);
}

/** R-tree hits, collected by {@link collectHit} instead of into a new array per query. */
let hitBuffer = new Uint32Array(64);
let hitCount = 0;

/** A Flatbush filter that records each hit in {@link hitBuffer} and keeps none in the result array. */
function collectHit(hit: number): boolean {
  if (hitCount === hitBuffer.length) {
    const grown = new Uint32Array(2 * hitBuffer.length);
    grown.set(hitBuffer);
    hitBuffer = grown;
  }
  hitBuffer[hitCount++] = hit;
  return false;
}

/**
 * The building last found to shade a whole segment, by its projected footprint (which a route's slices share).
 * The sun moves about 2.5 degrees a slice, and a sidewalk's next segment is beside the same buildings,
 * so with a low sun that building usually shades the next slice, or the next edge, too,
 * and one test of it replaces a search for every shadow and tree nearby.
 */
export interface Blocker {
  footprint: ShadowPiece | null;
}

/** Each index's building shadows by footprint, made when a {@link Blocker} is first looked up. */
const shadowsByFootprint = new WeakMap<ShadowIndex, Map<ShadowPiece, BuildingShadow>>();

function shadowOf(index: ShadowIndex, footprint: ShadowPiece): BuildingShadow | undefined {
  let byFootprint = shadowsByFootprint.get(index);
  if (byFootprint === undefined) {
    byFootprint = new Map();
    for (const shadow of index.shadows) {
      if (shadow.footprint !== undefined) {
        byFootprint.set(shadow.footprint, shadow);
      }
    }
    shadowsByFootprint.set(index, byFootprint);
  }
  return byFootprint.get(footprint);
}

/** Whether an index has no shadow of any kind, so every stretch is in the sun. */
export function castsNothing(index: ShadowIndex): boolean {
  return index.tree === null && index.treeGrid === null && (index.relief?.ground ?? null) === null;
}

/** Whether the intervals, which it merges, cover all of `[0, 1]`. */
function coversAll(found: Intervals): boolean {
  if (found.count === 0) {
    return false;
  }
  mergeIntervals(found);
  return found.count === 1 && (found.starts[0] as number) <= 0 && (found.ends[0] as number) >= 1;
}

/**
 * Add to {@link buildingFound} the parameter intervals of the segment `a`-`b` (its box `minX` to `maxY`) that one building or shed shades:
 * in 3D on known ground with `relief` (see {@link wallIntervals}), else by its flat shadow.
 * A zero-length segment gets all of `[0, 1]` when its point is shaded; its one ground is `zA`.
 */
function addBuildingIntervals(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  zA: number,
  zB: number,
  shadow: BuildingShadow,
  relief: Relief | null,
  ux: number,
  uy: number,
): void {
  if (shadow.maxX < minX || shadow.minX > maxX || shadow.maxY < minY || shadow.minY > maxY) {
    return;
  }
  const degenerate = ax === bx && ay === by;
  if (shadow instanceof DeckShadow) {
    if (relief !== null) {
      deckIntervals(ax, ay, bx, by, zA, degenerate ? zA : zB, shadow, ux, uy, relief.tanAltitude, relief.maxShadowLengthM, buildingFound);
    }
    return;
  }
  if (relief !== null && shadow instanceof WallShadow) {
    const footprint = shadow.footprint;
    if (!(footprint.maxX < minX || footprint.minX > maxX || footprint.maxY < minY || footprint.minY > maxY)) {
      const headroomM = shadow.roofM - HEADROOM_M;
      if (!degenerate) {
        const first = buildingFound.count;
        pieceIntervals(ax, ay, bx, by, footprint, buildingFound);
        if (zA > headroomM || zB > headroomM) {
          // The part of the stretch low enough, whose height is linear.
          const w = zA === zB ? 0 : (headroomM - zA) / (zB - zA);
          clipIntervals(buildingFound, first, zA > headroomM ? w : 0, zB > headroomM ? w : 1, zA > headroomM && zB > headroomM);
        }
      } else if (zA <= headroomM && insideRings(ax, ay, footprint.rings)) {
        addInterval(buildingFound, 0, 1);
        return;
      }
    }
    wallIntervals(ax, ay, bx, by, zA, degenerate ? zA : zB, shadow, ux, uy, relief.tanAltitude, relief.maxShadowLengthM, buildingFound);
    return;
  }
  const pieces = shadow.pieces;
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i] as ShadowPiece;
    if (piece.maxX < minX || piece.minX > maxX || piece.maxY < minY || piece.minY > maxY) {
      continue;
    }
    if (degenerate) {
      if (insideRings(ax, ay, piece.rings)) {
        addInterval(buildingFound, 0, 1);
        return;
      }
      continue;
    }
    const first = buildingFound.count;
    pieceIntervals(ax, ay, bx, by, piece, buildingFound);
    // One piece over the whole segment: the building's others can only repeat it.
    if (buildingFound.count === first + 1 && buildingFound.starts[first] === 0 && buildingFound.ends[first] === 1) {
      return;
    }
  }
}

/**
 * Fraction (0 to 1) of the segment's length that lies in shadow, computed exactly:
 * the segment is intersected with every nearby building's shadow pieces,
 * the covered stretches are merged where they overlap, and their lengths are summed.
 * Tree shadows count as the share of sun they block (see `combinedShade`),
 * so a stretch under one bare tree in winter is half shaded.
 * A stretch inside a building footprint counts as shaded (arcades, passages; not one over the roof, see `HEADROOM_M`),
 * since the footprint is part of the building's shadow; a hole such as a courtyard does not.
 * A zero-length segment counts as 1 if its point is in shadow, else 0.
 * With the sun down the whole segment is in shade, so the result is 1.
 * `zFrom` and `zTo` are the ground's elevations at the ends, for an index made with `terrain` (see {@link shadedFractionBetween}).
 */
export function shadedFraction(segment: Segment, index: ShadowIndex, zFrom = NaN, zTo = NaN): number {
  if (index.allShade) {
    return 1;
  }
  if (castsNothing(index)) {
    return 0;
  }
  return shadedFractionBetween(
    index.projection.project(segment.from[0], segment.from[1]),
    index.projection.project(segment.to[0], segment.to[1]),
    index,
    zFrom,
    zTo,
  );
}

/**
 * {@link shadedFraction} of the segment from `a` to `b`, already in the index's local meters,
 * so a path of many segments projects each of its points once.
 * On an index made with `terrain`, `zA` and `zB` are the ground's elevations at `a` and `b`, linear between them:
 * buildings and trees on known ground then shade it in 3D (see {@link wallIntervals} and `crownInterval`),
 * and so does the terrain itself, with a `caster` (see {@link TerrainShadow}).
 * Without them (or `NaN`), every shadow is flat, as is any of a building or tree whose own ground isn't known.
 * A tree whose ground is exactly that of both ends is tested by its flat shadow polygon too (see `treeShadowInterval`),
 * so on level ground the result is the same as on an index without terrain.
 * `blocker`, when given, is tried before anything else, and set to the building that completes the segment's shade:
 * it only saves time, never changes the result.
 */
export function shadedFractionBetween(a: MetricPoint, b: MetricPoint, index: ShadowIndex, zA = NaN, zB = NaN, blocker: Blocker | null = null): number {
  if (index.allShade) {
    return 1;
  }
  const tree = index.tree;
  if (castsNothing(index)) {
    return 0;
  }
  const [ax, ay] = a;
  const [bx, by] = b;
  const degenerate = ax === bx && ay === by;
  const minX = Math.min(ax, bx);
  const minY = Math.min(ay, by);
  const maxX = Math.max(ax, bx);
  const maxY = Math.max(ay, by);
  // The R-tree finds the shadows whose boxes in its frame come within `CLEARANCE_M` of the segment's.
  // The rest lie farther than that from it, so they would add no stretch.
  // The building stretches are merged, so the order the R-tree finds them in doesn't matter.
  const [ux, uy] = index.along;
  const au = ax * ux + ay * uy;
  const av = ay * ux - ax * uy;
  const bu = bx * ux + by * uy;
  const bv = by * ux - bx * uy;
  // The relief, when this stretch is tested in 3D.
  const relief = Number.isNaN(zA) || Number.isNaN(zB) ? null : index.relief;
  // Last time's blocker first: it usually still covers the whole segment, which then needs no search.
  if (blocker !== null && blocker.footprint !== null) {
    const tried = shadowOf(index, blocker.footprint);
    if (tried !== undefined) {
      buildingFound.count = 0;
      addBuildingIntervals(ax, ay, bx, by, minX, minY, maxX, maxY, zA, zB, tried, relief, ux, uy);
      if (coversAll(buildingFound)) {
        return 1;
      }
    }
  }
  hitCount = 0;
  tree?.search(
    Math.min(au, bu) - CLEARANCE_M,
    Math.min(av, bv) - CLEARANCE_M,
    Math.max(au, bu) + CLEARANCE_M,
    Math.max(av, bv) + CLEARANCE_M,
    collectHit,
  );
  buildingFound.count = 0;
  for (let h = 0; h < hitCount; h++) {
    const shadow = index.shadows[hitBuffer[h] as number];
    if (shadow === undefined) {
      continue;
    }
    const before = buildingFound.count;
    addBuildingIntervals(ax, ay, bx, by, minX, minY, maxX, maxY, zA, zB, shadow, relief, ux, uy);
    if (buildingFound.count === before) {
      continue;
    }
    // Once the stretches found cover the whole segment, the rest can only add stretches inside `[0, 1]`,
    // so neither they nor the trees change its shade: a point (whose stretch is always all of `[0, 1]`) or a segment is all shaded.
    if (coversAll(buildingFound)) {
      if (blocker !== null && shadow.footprint !== undefined) {
        blocker.footprint = shadow.footprint;
      }
      return 1;
    }
  }
  if (relief !== null && relief.ground !== null) {
    const before = buildingFound.count;
    relief.ground.shadedParts(ax, ay, bx, by, zA, degenerate ? zA : zB, addGroundPart);
    if (buildingFound.count > before && coversAll(buildingFound)) {
      return 1;
    }
  }
  // In the order of `treeShadows`, not the grid's cells', so the product of their light comes out the same,
  // to the last bit, from an index over just some of the same trees in the same order
  // (as a route's slice indexes only the trees near the walks it allows).
  const { treeGrid } = index;
  const treeCount = treeGrid === null ? 0 : treeGrid.search(
    Math.min(au, bu) - CLEARANCE_M,
    Math.min(av, bv) - CLEARANCE_M,
    Math.max(au, bu) + CLEARANCE_M,
    Math.max(av, bv) + CLEARANCE_M,
  );
  // Read after the search, which may replace it.
  const treeHits = treeGrid?.hits;
  treeFound.count = 0;
  let light = 1;
  for (let h = 0; h < treeCount; h++) {
    const hit = treeHits?.[h] as number;
    const shadow = index.treeShadows[hit];
    if (shadow === undefined) {
      continue;
    }
    const crown = relief === null ? null : relief.crowns[hit] ?? null;
    // A point has one ground: `zA`.
    const zEnd = degenerate ? zA : zB;
    const found = relief !== null && crown !== null && !(zA === crown.groundM && zEnd === crown.groundM)
      ? crownInterval(ax, ay, bx, by, zA, zEnd, crown, ux, uy, relief.tanAltitude, relief.maxShadowLengthM)
      : treeShadowInterval(au, av, bu, bv, shadow);
    if (!found) {
      continue;
    }
    if (degenerate) {
      light *= 1 - shadow.opacity;
    } else if (crownFound.hi - crownFound.lo > MIN_PARAMETER_GAP) {
      treeFound.opacities[treeFound.count] = shadow.opacity;
      addInterval(treeFound, crownFound.lo, crownFound.hi);
    }
  }
  if (degenerate) {
    return 1 - light;
  }
  // Float noise in the crossing parameters can push the sum a hair past 1.
  if (treeFound.count === 0) {
    return Math.min(1, coveredLength(buildingFound));
  }
  return Math.min(1, combinedShade(buildingFound, treeFound));
}
