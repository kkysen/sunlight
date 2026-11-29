import { shadedFractionBetween, type ShadowIndex } from "./shadowIndex";
import { gridToLat, gridToLng } from "./tiles";
import type { WalkGraph } from "./walkGraph";
import { ALWAYS_SHADED } from "./walkTiles";

/**
 * Sun and shade walking routes: A* over the walking graph,
 * with each edge's shade taken at the time the walk reaches it.
 */

/** Assumed walking speed, in meters per second (about 4.7 km/h). */
export const WALK_SPEED_MPS = 1.3;

/**
 * Length of one time slice, in seconds: shade is computed for one sun position per slice of the walk.
 * The sun moves about 2.5 degrees in 10 minutes, so shadows barely change within one.
 */
export const SLICE_S = 600;

/** Meters walked in one time slice. */
export const SLICE_M = WALK_SPEED_MPS * SLICE_S;

/** Largest shade weight tried; with it, a fully shaded meter costs 5 sunny ones in Sun mode. */
const MAX_WEIGHT = 4;

/** Bisection steps on the weight after trying {@link MAX_WEIGHT}. */
const WEIGHT_STEPS = 4;

export type RouteMode = "sun" | "shade";

/** Shade fraction (0 to 1) of an edge during a time slice. */
export type EdgeShade = (edge: number, slice: number) => number;

/** The time slice in which a walk reaches a point `distanceM` meters along. */
export function sliceAt(distanceM: number): number {
  return Math.floor(distanceM / SLICE_M);
}

/**
 * How many edge shades were computed (not read from the cache), and the milliseconds that took,
 * estimated from timing one in every {@link TIMED_EVERY} of them.
 */
export interface ShadeStats {
  computed: number;
  ms: number;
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
 */
export function edgeShadeFromIndexes(
  graph: WalkGraph,
  indexes: readonly ShadowIndex[],
  stats: ShadeStats | null = null,
): EdgeShade {
  const clockMs = stats === null ? 0 : clockReadMs();
  const compute = stats === null
    ? edgeShade
    : (g: WalkGraph, edge: number, index: ShadowIndex): number => {
      stats.computed += 1;
      if (stats.computed % TIMED_EVERY !== 0) {
        return edgeShade(g, edge, index);
      }
      const startMs = performance.now();
      const value = edgeShade(g, edge, index);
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
    const value = compute(graph, edge, index);
    sliceCache[edge] = value;
    return value;
  };
}

function edgeShade(graph: WalkGraph, edge: number, index: ShadowIndex): number {
  // With the sun down, everything is in shade.
  if (index.allShade || ((graph.edgeFlags[edge] ?? 0) & ALWAYS_SHADED) !== 0) {
    return 1;
  }
  // No buildings or trees to cast shade: skip projecting the points.
  if (index.tree === null && index.treeTree === null) {
    return 0;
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
      shaded += units * shadedFractionBetween(from, to, index);
      total += units;
    }
    from = to;
  }
  return total === 0 ? 0 : shaded / total;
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

/**
 * A* from `start` to `end`, each edge costing `length * (1 + weight * penalty)`,
 * with its shade taken in the slice at which the walk reaches it
 * (from the length walked along the best path so far).
 * Straight-line distance is the heuristic: no edge costs less than its length.
 */
export function findRoute(
  graph: WalkGraph,
  start: number,
  end: number,
  mode: RouteMode,
  weight: number,
  shade: EdgeShade,
): Route | null {
  const n = graph.nodeX.length;
  const cost = new Float64Array(n).fill(Infinity);
  const walked = new Float64Array(n);
  const via = new Int32Array(n).fill(-1);
  const done = new Uint8Array(n);
  const endX = graph.nodeX[end] ?? 0;
  const endY = graph.nodeY[end] ?? 0;
  const heuristic = (node: number): number =>
    Math.hypot((graph.nodeX[node] ?? 0) - endX, (graph.nodeY[node] ?? 0) - endY) * graph.metersPerUnit;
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
    const slice = sliceAt(nodeWalked);
    for (const edge of graph.adjacency[node] ?? []) {
      const a = graph.edgeA[edge] ?? 0;
      const next = a === node ? (graph.edgeB[edge] ?? 0) : a;
      if (done[next] === 1) {
        continue;
      }
      const length = graph.edgeLengthM[edge] ?? 0;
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
    targetM += length * (1 - penalty(mode, shade(edge, sliceAt(lengthM))));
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
 * `checkpoint` runs between A* runs; when it resolves true, the search is abandoned (returns null).
 */
export async function chooseRoute(
  graph: WalkGraph,
  start: number,
  end: number,
  mode: RouteMode,
  detour: number,
  shade: EdgeShade,
  checkpoint: () => Promise<boolean> = () => Promise.resolve(false),
): Promise<RouteChoice | null> {
  const shortest = findRoute(graph, start, end, mode, 0, shade);
  if (shortest === null) {
    return null;
  }
  let best: RouteChoice = { route: shortest, shortest, weight: 0, runs: 1 };
  if (detour <= 0) {
    return best;
  }
  const maxLengthM = shortest.lengthM * (1 + detour);
  const share = (route: Route): number => (route.lengthM === 0 ? 0 : route.targetM / route.lengthM);
  let low = 0;
  let high = MAX_WEIGHT;
  let runs = 1;
  for (let step = 0; step <= WEIGHT_STEPS; step++) {
    const weight = step === 0 ? MAX_WEIGHT : (low + high) / 2;
    if (await checkpoint()) {
      return null;
    }
    const route = findRoute(graph, start, end, mode, weight, shade);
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
