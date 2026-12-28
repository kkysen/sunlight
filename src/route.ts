import { heightAlong, type EdgeProfile, type WalkGround } from "./ground";
import { castsNothing, shadedFractionBetween, type Blocker, type ShadowIndex } from "./shadowIndex";
import type { ShadowPiece } from "./shadow";
import { gridToLat, gridToLng } from "./tiles";
import type { WalkGraph } from "./walkGraph";
import { ALWAYS_SHADED, WALK_FLAGS } from "./walkTiles";

/** Longest straight-line walk planned, in meters (the area stays within about 8 by 8 tiles). */
export const MAX_WALK_M = 6000;

/**
 * Sun and shade walking routes: A* over the walking graph,
 * with each edge's shade taken at the time the walk reaches it.
 */

/** The usual walking speed, in meters per second (about 4.7 km/h), until the visitor's own is known (`src/walkingSpeed.ts`). */
export const WALK_SPEED_MPS = 1.3;

/**
 * Length of one time slice, in seconds: shade is computed for one sun position per slice of the walk.
 * The sun moves about 2.5 degrees in 10 minutes, so shadows barely change within one.
 */
export const SLICE_S = 600;

/** Meters walked in one time slice, at the usual speed. */
export const SLICE_M = WALK_SPEED_MPS * SLICE_S;

/** Largest shade weight tried; with it, a fully shaded meter costs 5 sunny ones in Sun mode. */
const MAX_WEIGHT = 4;

/** The detour slider's end. Every walk at one time can have a detour up to this, and a longer one has to be typed. */
export const SURE_DETOUR = 0.5;

/** {@link MAX_WEIGHT} for a detour over {@link SURE_DETOUR}, which would hardly make a walk longer otherwise. */
const FAR_MAX_WEIGHT = 100;

/**
 * How far to each side of a sidewalk's line people walk, in meters: enough to find a strip of sun or shade,
 * and still off the curb and the buildings on Philadelphia's narrowest usual sidewalks (8 ft).
 */
export const SIDEWALK_SIDE_M = 0.8;

/** Bisection steps on the weight after trying {@link MAX_WEIGHT}. */
const WEIGHT_STEPS = 4;

export type RouteMode = "sun" | "shade";

/** Shade fraction (0 to 1) of an edge during a time slice. */
export interface EdgeShade {
  (edge: number, slice: number): number;
  /** Meters walked in one time slice: {@link SLICE_M} when absent. */
  sliceM?: number;
}

/** The time slice in which a walk reaches a point `distanceM` meters along. */
export function sliceAt(distanceM: number, sliceM = SLICE_M): number {
  return Math.floor(distanceM / sliceM);
}

/**
 * How many edge shades were computed (not read from the cache), and the milliseconds that took,
 * estimated from timing one in every {@link TIMED_EVERY} of them;
 * and with the ground in 3D, how many edges' ground profiles were first asked for, and their time (part of `ms` too).
 */
export interface ShadeStats {
  computed: number;
  ms: number;
  profiles: number;
  profileMs: number;
}

/**
 * Timing every edge shade, two clock reads around work of a few microseconds,
 * added a large share to the time it measured, so only one in this many is timed.
 */
const TIMED_EVERY = 32;

/**
 * Milliseconds between two clock reads with nothing in between, the median of a few hundred:
 * a timed edge shade includes that much clock time, which {@link TIMED_EVERY} would multiply.
 */
function clockReadMs(): number {
  const gaps: number[] = [];
  for (let i = 0; i < 301; i++) {
    const startMs = performance.now();
    gaps.push(performance.now() - startMs);
  }
  gaps.sort((p, q) => p - q);
  return gaps[150] ?? 0;
}

/**
 * Edge shade from one shadow index per time slice (the last one is used for any later slice),
 * cached per edge and slice. `covered`, `tunnel`, and `indoor` edges are always in shade.
 * `indexes` is read on each call, so it may grow after this is made:
 * a departure window adds the slices for later departures as it reaches them,
 * sharing the cache of the slices already there.
 * `stats`, when given, counts the shades computed and estimates their time (for timing runs).
 * `ground`, when given, is the ground along `graph`'s edges, for indexes made with terrain:
 * each edge is then shaded in 3D, stretch by stretch between its profile's breakpoints.
 * With `mode`, sidewalks are walked on their best side for it, stretch by stretch.
 */
export function edgeShadeFromIndexes(
  graph: WalkGraph,
  indexes: readonly ShadowIndex[],
  stats: ShadeStats | null = null,
  ground: WalkGround | null = null,
  mode: RouteMode | null = null,
): EdgeShade {
  const clockMs = stats === null ? 0 : clockReadMs();
  // An edge added since the ground was made has no profile, and is shaded flat.
  let profileOf = (edge: number): EdgeProfile | null =>
    ground !== null && edge < ground.edgeCount ? ground.profile(edge) : null;
  if (stats !== null && ground !== null) {
    const asked = new Uint8Array(ground.edgeCount);
    profileOf = (edge) => {
      if (edge >= ground.edgeCount) {
        return null;
      }
      if (asked[edge] === 1) {
        return ground.profile(edge);
      }
      asked[edge] = 1;
      const startMs = performance.now();
      const profile = ground.profile(edge);
      stats.profileMs += performance.now() - startMs - clockMs;
      stats.profiles += 1;
      return profile;
    };
  }
  /** Per edge, the building that last shaded all of its last segment, tried first in the next slice. */
  const blockers: Array<ShadowPiece | undefined> = [];
  const blocker: Blocker = { footprint: null };
  const shadeOf = (g: WalkGraph, edge: number, index: ShadowIndex): number => {
    // An edge new to this search starts with the last edge's blocker: the search moves from one edge to the next.
    blocker.footprint = blockers[edge] ?? blocker.footprint;
    const shade = edgeShade(g, edge, index, profileOf, blocker, mode);
    blockers[edge] = blocker.footprint ?? undefined;
    return shade;
  };
  const compute = stats === null
    ? shadeOf
    : (g: WalkGraph, edge: number, index: ShadowIndex): number => {
      stats.computed += 1;
      if (stats.computed % TIMED_EVERY !== 0) {
        return shadeOf(g, edge, index);
      }
      const startMs = performance.now();
      const value = shadeOf(g, edge, index);
      stats.ms += (performance.now() - startMs - clockMs) * TIMED_EVERY;
      return value;
    };
  const cache: Array<Float32Array | undefined> = [];
  return (edge, slice) => {
    const s = Math.min(slice, indexes.length - 1);
    const index = indexes[s];
    if (index === undefined) {
      return 0;
    }
    let sliceCache = cache[s];
    if (sliceCache === undefined) {
      sliceCache = new Float32Array(graph.edgeA.length).fill(NaN);
      cache[s] = sliceCache;
    }
    if (edge >= sliceCache.length) {
      // Edges added after this slice was first read (a walk's start and end) aren't cached.
      return compute(graph, edge, index);
    }
    const cached = sliceCache[edge] ?? NaN;
    if (!Number.isNaN(cached)) {
      return cached;
    }
    // As stored, in 32 bits, so that the first read gives the same as every later one.
    sliceCache[edge] = compute(graph, edge, index);
    return sliceCache[edge] as number;
  };
}

/** {@link shadedFractionBetween} along the side of a sidewalk with the most of `mode`'s target, or its middle. */
function bestSide(mode: RouteMode): typeof shadedFractionBetween {
  const best = mode === "sun" ? 0 : 1;
  return (from, to, index, zFrom, zTo, blocker) => {
    let shaded = shadedFractionBetween(from, to, index, zFrom, zTo, blocker);
    const [x0, y0] = from;
    const [x1, y1] = to;
    const lengthM = Math.hypot(x1 - x0, y1 - y0);
    if (lengthM === 0) {
      return shaded;
    }
    const dx = (-(y1 - y0) / lengthM) * SIDEWALK_SIDE_M;
    const dy = ((x1 - x0) / lengthM) * SIDEWALK_SIDE_M;
    for (let side = -1; side <= 1 && shaded !== best; side += 2) {
      const beside = shadedFractionBetween(
        [x0 + side * dx, y0 + side * dy], [x1 + side * dx, y1 + side * dy], index, zFrom, zTo, blocker,
      );
      shaded = mode === "sun" ? Math.min(shaded, beside) : Math.max(shaded, beside);
    }
    return shaded;
  };
}

function edgeShade(
  graph: WalkGraph,
  edge: number,
  index: ShadowIndex,
  profileOf: (edge: number) => EdgeProfile | null,
  blocker: Blocker,
  mode: RouteMode | null,
): number {
  // With the sun down, everything is in shade.
  if (index.allShade || ((graph.edgeFlags[edge] ?? 0) & ALWAYS_SHADED) !== 0) {
    return 1;
  }
  // Nothing to cast shade: skip projecting the points.
  if (castsNothing(index)) {
    return 0;
  }
  const stretch = mode !== null && ((graph.edgeFlags[edge] ?? 0) & WALK_FLAGS.sidewalk) !== 0
    ? bestSide(mode) : shadedFractionBetween;
  const profile = index.relief === null ? null : profileOf(edge);
  if (profile !== null) {
    return edgeShadeOnGround(graph, edge, index, profile, blocker, stretch);
  }
  const geometry = graph.edgeGeometry[edge] ?? [];
  let shaded = 0;
  let total = 0;
  // Each point projected once, though it ends one segment and starts the next.
  let from = index.projection.project(gridToLng(geometry[0] ?? 0), gridToLat(geometry[1] ?? 0));
  for (let i = 2; i + 1 < geometry.length; i += 2) {
    const X = geometry[i] ?? 0;
    const Y = geometry[i + 1] ?? 0;
    const to = index.projection.project(gridToLng(X), gridToLat(Y));
    const units = Math.hypot(X - (geometry[i - 2] ?? 0), Y - (geometry[i - 1] ?? 0));
    if (units > 0) {
      shaded += units * stretch(from, to, index, NaN, NaN, blocker);
      total += units;
    }
    from = to;
  }
  return total === 0 ? 0 : shaded / total;
}

/**
 * How close, in meters along an edge, a profile's breakpoint may be to one of the polyline's points to count as that point:
 * the profile keeps its distances as 32-bit floats.
 */
const BREAKPOINT_SLACK_M = 1e-4;

/**
 * {@link edgeShade} on the ground: the polyline cut also at the profile's breakpoints,
 * so the ground is linear along each stretch, which is then shaded in 3D.
 * Each stretch counts by its length, as the polyline's segments do.
 */
function edgeShadeOnGround(
  graph: WalkGraph,
  edge: number,
  index: ShadowIndex,
  profile: EdgeProfile,
  blocker: Blocker,
  stretch: typeof shadedFractionBetween,
): number {
  const geometry = graph.edgeGeometry[edge] ?? [];
  let units = 0;
  for (let i = 2; i + 1 < geometry.length; i += 2) {
    units += Math.hypot((geometry[i] ?? 0) - (geometry[i - 2] ?? 0), (geometry[i + 1] ?? 0) - (geometry[i - 1] ?? 0));
  }
  if (units === 0) {
    return 0;
  }
  // The profile's distances are in meters along the edge, in proportion to grid units.
  const metersPerUnit = (graph.edgeLengthM[edge] ?? 0) / units;
  const { distanceM, heightM } = profile;
  let next = 1;
  let shaded = 0;
  let along = 0;
  let from = index.projection.project(gridToLng(geometry[0] ?? 0), gridToLat(geometry[1] ?? 0));
  let zFrom = heightAlong(profile, 0);
  for (let i = 2; i + 1 < geometry.length; i += 2) {
    const X0 = geometry[i - 2] ?? 0;
    const Y0 = geometry[i - 1] ?? 0;
    const X1 = geometry[i] ?? 0;
    const Y1 = geometry[i + 1] ?? 0;
    const segmentUnits = Math.hypot(X1 - X0, Y1 - Y0);
    const startM = along * metersPerUnit;
    along += segmentUnits;
    const endM = along * metersPerUnit;
    const to = index.projection.project(gridToLng(X1), gridToLat(Y1));
    const zTo = heightAlong(profile, endM);
    if (segmentUnits > 0) {
      // Breakpoints inside this segment, each ending a stretch.
      let w = 0;
      let point = from;
      let z = zFrom;
      while (next < distanceM.length && (distanceM[next] as number) < endM - BREAKPOINT_SLACK_M) {
        const breakM = distanceM[next] as number;
        if (breakM > startM + BREAKPOINT_SLACK_M) {
          const breakW = (breakM - startM) / (endM - startM);
          const breakPoint = index.projection.project(gridToLng(X0 + breakW * (X1 - X0)), gridToLat(Y0 + breakW * (Y1 - Y0)));
          const breakZ = heightM[next] as number;
          shaded += segmentUnits * (breakW - w) * stretch(point, breakPoint, index, z, breakZ, blocker);
          w = breakW;
          point = breakPoint;
          z = breakZ;
        }
        next++;
      }
      shaded += segmentUnits * (1 - w) * stretch(point, to, index, z, zTo, blocker);
    }
    from = to;
    zFrom = zTo;
  }
  return shaded / units;
}

/** A walk through the graph. */
export interface Route {
  /** Edges in walking order, and the node each starts from. */
  edges: number[];
  fromNodes: number[];
  lengthM: number;
  /** Meters in sun in Sun mode, or in shade in Shade mode. */
  targetM: number;
}

/** Binary min-heap of node ids keyed by priority, with lazy deletion. */
class Heap {
  private readonly nodes: number[] = [];
  private readonly keys: number[] = [];

  get size(): number {
    return this.nodes.length;
  }

  /** The smallest key, of the node {@link pop} would return. */
  get topKey(): number {
    return this.keys[0] ?? Infinity;
  }

  push(node: number, key: number): void {
    let i = this.nodes.length;
    this.nodes.push(node);
    this.keys.push(key);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if ((this.keys[parent] ?? 0) <= key) {
        break;
      }
      this.nodes[i] = this.nodes[parent] ?? 0;
      this.keys[i] = this.keys[parent] ?? 0;
      i = parent;
    }
    this.nodes[i] = node;
    this.keys[i] = key;
  }

  /** Remove and return the node with the smallest key. */
  pop(): number {
    const top = this.nodes[0] ?? 0;
    const lastNode = this.nodes.pop() ?? 0;
    const lastKey = this.keys.pop() ?? 0;
    const n = this.nodes.length;
    if (n > 0) {
      let i = 0;
      for (;;) {
        const left = 2 * i + 1;
        if (left >= n) {
          break;
        }
        const right = left + 1;
        const child = right < n && (this.keys[right] ?? 0) < (this.keys[left] ?? 0) ? right : left;
        if ((this.keys[child] ?? 0) >= lastKey) {
          break;
        }
        this.nodes[i] = this.nodes[child] ?? 0;
        this.keys[i] = this.keys[child] ?? 0;
        i = child;
      }
      this.nodes[i] = lastNode;
      this.keys[i] = lastKey;
    }
    return top;
  }
}

/** How much of an edge's length counts against it: its shade in Sun mode, its sun in Shade mode. */
function penalty(mode: RouteMode, shade: number): number {
  return mode === "sun" ? shade : 1 - shade;
}

/** What {@link findRoute} may rule nodes out by. */
export interface RouteBounds {
  /** Per node, the walking distance from the start, and to the end, in meters (`Infinity` where unreachable). */
  fromStartM: Float64Array;
  toEndM: Float64Array;
  /** The longest route wanted, in meters. */
  maxLengthM: number;
}

/** The walking distance from `source` to every node within `limitM` (`Infinity` for the rest). */
export function walkingDistances(graph: WalkGraph, source: number, limitM = Infinity): Float64Array {
  const distances = new Float64Array(graph.nodeX.length).fill(Infinity);
  const heap = new Heap();
  distances[source] = 0;
  heap.push(source, 0);
  while (heap.size > 0) {
    const key = heap.topKey;
    const node = heap.pop();
    if (key > (distances[node] as number)) {
      continue;
    }
    const edges = graph.adjacency[node] ?? [];
    for (let i = 0; i < edges.length; i++) {
      const edge = edges[i] as number;
      const a = graph.edgeA[edge] as number;
      const next = a === node ? graph.edgeB[edge] as number : a;
      const distance = key + (graph.edgeLengthM[edge] as number);
      if (distance <= limitM && distance < (distances[next] as number)) {
        distances[next] = distance;
        heap.push(next, distance);
      }
    }
  }
  return distances;
}

/** The {@link RouteBounds} of routes from `start` to `end` of at most `maxLengthM`. */
export function routeBounds(graph: WalkGraph, start: number, end: number, maxLengthM: number): RouteBounds {
  // A little slack, so float noise never rules out a route of exactly the longest length.
  const limitM = maxLengthM + 1e-6;
  return {
    fromStartM: walkingDistances(graph, start, limitM),
    toEndM: walkingDistances(graph, end, limitM),
    maxLengthM: limitM,
  };
}

/**
 * A* from `start` to `end`, each edge costing `length * (1 + weight * penalty)`,
 * with its shade taken in the slice at which the walk reaches it
 * (from the length walked along the best path so far).
 * The heuristic is the walking distance left (`bounds.toEndM`, see {@link walkingDistances}): no edge costs less than its length.
 * Being exact for the length alone, it is never lower than a straight line, so fewer edges are reached and shaded.
 * Edges that no route of `bounds.maxLengthM` or less can take are skipped,
 * which nearly always leaves a route that is short enough as it was.
 * It can differ, since an edge's shade depends on when it's reached:
 * without a skipped edge, a node on the way may be reached by another path, and so at another time.
 * With `strict`, an edge is also skipped where the best path to it is already too long to finish in time.
 * The route found is then always short enough (each path kept can still finish by the shortest way),
 * but not always the cheapest that is: a shorter path that a cheaper one displaced is not taken up again.
 * Without `bounds`, the heuristic is the straight line, and no node is skipped.
 */
export function findRoute(
  graph: WalkGraph,
  start: number,
  end: number,
  mode: RouteMode,
  weight: number,
  shade: EdgeShade,
  bounds: RouteBounds | null = null,
  strict = false,
): Route | null {
  const n = graph.nodeX.length;
  const cost = new Float64Array(n).fill(Infinity);
  const walked = new Float64Array(n);
  const via = new Int32Array(n).fill(-1);
  const done = new Uint8Array(n);
  const endX = graph.nodeX[end] ?? 0;
  const endY = graph.nodeY[end] ?? 0;
  const heuristic = (node: number): number => bounds !== null
    ? bounds.toEndM[node] as number
    : Math.hypot((graph.nodeX[node] ?? 0) - endX, (graph.nodeY[node] ?? 0) - endY) * graph.metersPerUnit;
  const heap = new Heap();
  cost[start] = 0;
  heap.push(start, heuristic(start));
  while (heap.size > 0) {
    const node = heap.pop();
    if (done[node] === 1) {
      continue;
    }
    done[node] = 1;
    if (node === end) {
      break;
    }
    const nodeCost = cost[node] ?? 0;
    const nodeWalked = walked[node] ?? 0;
    const slice = sliceAt(nodeWalked, shade.sliceM);
    for (const edge of graph.adjacency[node] ?? []) {
      const a = graph.edgeA[edge] ?? 0;
      const next = a === node ? (graph.edgeB[edge] ?? 0) : a;
      if (done[next] === 1) {
        continue;
      }
      const length = graph.edgeLengthM[edge] ?? 0;
      if (bounds !== null) {
        const walkedM = strict ? nodeWalked : bounds.fromStartM[node] as number;
        if (walkedM + length + (bounds.toEndM[next] as number) > bounds.maxLengthM) {
          continue;
        }
      }
      const edgeCost = weight === 0 ? length : length * (1 + weight * penalty(mode, shade(edge, slice)));
      const nextCost = nodeCost + edgeCost;
      if (nextCost < (cost[next] ?? Infinity)) {
        cost[next] = nextCost;
        walked[next] = nodeWalked + length;
        via[next] = edge;
        heap.push(next, nextCost + heuristic(next));
      }
    }
  }
  if (done[end] !== 1) {
    return null;
  }
  const edges: number[] = [];
  const fromNodes: number[] = [];
  for (let node = end; node !== start;) {
    const edge = via[node] ?? -1;
    const a = graph.edgeA[edge] ?? 0;
    const from = a === node ? (graph.edgeB[edge] ?? 0) : a;
    edges.push(edge);
    fromNodes.push(from);
    node = from;
  }
  edges.reverse();
  fromNodes.reverse();
  return measure(graph, edges, fromNodes, mode, shade);
}

/** Length and meters in the mode's target (sun or shade) of a walk along `edges`. */
function measure(
  graph: WalkGraph,
  edges: number[],
  fromNodes: number[],
  mode: RouteMode,
  shade: EdgeShade,
): Route {
  let lengthM = 0;
  let targetM = 0;
  for (const edge of edges) {
    const length = graph.edgeLengthM[edge] ?? 0;
    targetM += length * (1 - penalty(mode, shade(edge, sliceAt(lengthM, shade.sliceM))));
    lengthM += length;
  }
  return { edges, fromNodes, lengthM, targetM };
}

/** The chosen route and, for comparison, the shortest one. */
export interface RouteChoice {
  route: Route;
  shortest: Route;
  /** The shade weight chosen (0 for the shortest route). */
  weight: number;
  /** A* runs made. */
  runs: number;
}

/**
 * The route with the largest share in the mode's target (sun or shade)
 * whose length is at most `1 + detour` times the shortest's.
 * Tries the largest weight, then bisects the weight between the largest within the detour
 * and the smallest beyond it, keeping the best route within the detour.
 * When the largest weight's route is too long, it's also tried `strict` (see {@link findRoute}).
 * `checkpoint` runs between A* runs; when it resolves true, the search is abandoned (returns null).
 * `knownBounds`, when given, are the {@link routeBounds} for this detour, for a caller that made them already.
 * `knownShortest` is the shortest path for these endpoints, remeasured with this departure's shade.
 */
export async function chooseRoute(
  graph: WalkGraph,
  start: number,
  end: number,
  mode: RouteMode,
  detour: number,
  shade: EdgeShade,
  checkpoint: () => Promise<boolean> = () => Promise.resolve(false),
  knownBounds: RouteBounds | null = null,
  knownShortest: Route | null = null,
): Promise<RouteChoice | null> {
  const shortest = knownShortest === null
    ? findRoute(graph, start, end, mode, 0, shade)
    : measure(graph, knownShortest.edges, knownShortest.fromNodes, mode, shade);
  if (shortest === null) {
    return null;
  }
  let runs = knownShortest === null ? 1 : 0;
  let best: RouteChoice = { route: shortest, shortest, weight: 0, runs };
  if (detour <= 0) {
    return best;
  }
  const maxLengthM = shortest.lengthM * (1 + detour);
  const bounds = knownBounds ?? routeBounds(graph, start, end, maxLengthM);
  const share = (route: Route): number => (route.lengthM === 0 ? 0 : route.targetM / route.lengthM);
  let low = 0;
  const most = detour > SURE_DETOUR ? FAR_MAX_WEIGHT : MAX_WEIGHT;
  let high = most;
  for (let step = 0; step <= WEIGHT_STEPS; step++) {
    const weight = step === 0 ? most : (low + high) / 2;
    if (await checkpoint()) {
      return null;
    }
    const route = findRoute(graph, start, end, mode, weight, shade, bounds);
    runs += 1;
    if (route === null) {
      break;
    }
    if (route.lengthM <= maxLengthM) {
      if (share(route) > share(best.route)) {
        best = { route, shortest, weight, runs };
      }
      if (step === 0) {
        break;
      }
      low = weight;
    } else {
      high = weight;
      if (step === 0) {
        // A route right at the longest length, which the bisection's may stop well short of.
        const strict = findRoute(graph, start, end, mode, weight, shade, bounds, true);
        runs += 1;
        if (strict !== null && share(strict) > share(best.route)) {
          best = { route: strict, shortest, weight, runs };
        }
      }
    }
  }
  return { ...best, runs };
}

/** A route's line as `[lng, lat]` points, in walking order. */
export function routeLine(graph: WalkGraph, route: Route): Array<[number, number]> {
  const line: Array<[number, number]> = [];
  route.edges.forEach((edge, i) => {
    const geometry = graph.edgeGeometry[edge] ?? [];
    const forward = route.fromNodes[i] === graph.edgeA[edge];
    const count = geometry.length / 2;
    // Skip each edge's first point after the first edge: it's the previous edge's last.
    for (let k = i === 0 ? 0 : 1; k < count; k++) {
      const v = forward ? k : count - 1 - k;
      line.push([gridToLng(geometry[2 * v] ?? 0), gridToLat(geometry[2 * v + 1] ?? 0)]);
    }
  });
  return line;
}

/** One shade fraction per segment of `routeLine`, scored when the walk reaches its edge. */
export function routeExposure(graph: WalkGraph, route: Route, shade: EdgeShade): number[] {
  const result: number[] = [];
  let distanceM = 0;
  for (const edge of route.edges) {
    const fraction = shade(edge, sliceAt(distanceM, shade.sliceM));
    const points = (graph.edgeGeometry[edge]?.length ?? 0) / 2;
    for (let i = 1; i < points; i++) {
      result.push(fraction);
    }
    distanceM += graph.edgeLengthM[edge] ?? 0;
  }
  return result;
}
