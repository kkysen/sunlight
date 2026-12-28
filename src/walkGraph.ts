import { TILE_UNITS, TILE_ZOOM } from "./tiles";
import {
  checkedDecoder,
  fetchManifest,
  manifestTiles,
  TileCache,
  versionedTileFetcher,
  type Bounds,
  type Fetch,
} from "./tileSource";
import { decodeWalkTile, type WalkTile } from "./walkTiles";

/**
 * The walking graph for one walk: walking tiles stitched into one graph (`pipeline/WALK.md`, "Stitching"),
 * and the walk's start and end snapped onto it.
 */

const WORLD_UNITS = 2 ** 31;
const EARTH_CIRCUMFERENCE_M = 40_075_016.686;

/** World grid `X` (zoom-31 units, growing east) of a longitude, not rounded. */
export function lngToGrid(lng: number): number {
  return ((lng + 180) / 360) * WORLD_UNITS;
}

/** World grid `Y` (zoom-31 units, growing south) of a latitude, not rounded. */
export function latToGrid(lat: number): number {
  const rad = (lat * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * WORLD_UNITS;
}

/** Ground meters per grid unit at a latitude. */
export function metersPerUnit(lat: number): number {
  return (EARTH_CIRCUMFERENCE_M * Math.cos((lat * Math.PI) / 180)) / WORLD_UNITS;
}

/** Undirected walking graph in world grid units. */
export interface WalkGraph {
  nodeX: number[];
  nodeY: number[];
  /** Per node, the ids of its edges. */
  adjacency: number[][];
  edgeA: number[];
  edgeB: number[];
  edgeFlags: number[];
  edgeLengthM: number[];
  /** Per edge, its polyline from node `a` to node `b`, as `[X0, Y0, X1, Y1, ...]`. */
  edgeGeometry: number[][];
  /** Ground meters per grid unit, at the area's middle latitude (constant over a walk). */
  metersPerUnit: number;
}

export function addEdge(graph: WalkGraph, a: number, b: number, flags: number, geometry: number[]): number {
  const id = graph.edgeA.length;
  let units = 0;
  for (let i = 2; i < geometry.length; i += 2) {
    units += Math.hypot((geometry[i] ?? 0) - (geometry[i - 2] ?? 0), (geometry[i + 1] ?? 0) - (geometry[i - 1] ?? 0));
  }
  graph.edgeA.push(a);
  graph.edgeB.push(b);
  graph.edgeFlags.push(flags);
  graph.edgeLengthM.push(units * graph.metersPerUnit);
  graph.edgeGeometry.push(geometry);
  graph.adjacency[a]?.push(id);
  if (b !== a) {
    graph.adjacency[b]?.push(id);
  }
  return id;
}

export function addNode(graph: WalkGraph, X: number, Y: number): number {
  graph.nodeX.push(X);
  graph.nodeY.push(Y);
  graph.adjacency.push([]);
  return graph.nodeX.length - 1;
}

/** Tile columns and rows covering `area`, inclusive. */
export function tileRange(area: Bounds): { minX: number; minY: number; maxX: number; maxY: number } {
  return {
    minX: Math.floor(lngToGrid(area.west) / TILE_UNITS),
    maxX: Math.floor(lngToGrid(area.east) / TILE_UNITS),
    minY: Math.floor(latToGrid(area.north) / TILE_UNITS),
    maxY: Math.floor(latToGrid(area.south) / TILE_UNITS),
  };
}

/**
 * Stitch tiles into one graph, merging nodes with equal world coordinates,
 * keeping only edges whose end-node midpoint is inside `area`.
 * Each edge is stored in the tile holding that midpoint,
 * so the tiles of {@link tileRange} hold every edge kept.
 */
export function buildWalkGraph(tiles: readonly WalkTile[], area: Bounds): WalkGraph {
  const graph: WalkGraph = {
    nodeX: [],
    nodeY: [],
    adjacency: [],
    edgeA: [],
    edgeB: [],
    edgeFlags: [],
    edgeLengthM: [],
    edgeGeometry: [],
    metersPerUnit: metersPerUnit((area.south + area.north) / 2),
  };
  const minX = lngToGrid(area.west);
  const maxX = lngToGrid(area.east);
  const minY = latToGrid(area.north);
  const maxY = latToGrid(area.south);
  // Exact numeric node keys: offsets from a corner a little outside the area,
  // which stay under 2^24 for areas under about 250 tiles across.
  const baseX = Math.floor(minX) - TILE_UNITS;
  const baseY = Math.floor(minY) - TILE_UNITS;
  const ids = new Map<number, number>();
  for (const tile of tiles) {
    const originX = tile.x * TILE_UNITS;
    const originY = tile.y * TILE_UNITS;
    const local = new Int32Array(tile.nodeX.length).fill(-1);
    const nodeId = (i: number): number => {
      const existing = local[i] ?? -1;
      if (existing >= 0) {
        return existing;
      }
      const X = originX + (tile.nodeX[i] ?? 0);
      const Y = originY + (tile.nodeY[i] ?? 0);
      const key = (X - baseX) * 2 ** 24 + (Y - baseY);
      let id = ids.get(key);
      if (id === undefined) {
        id = addNode(graph, X, Y);
        ids.set(key, id);
      }
      local[i] = id;
      return id;
    };
    for (let e = 0; e < tile.edgeA.length; e++) {
      const a = tile.edgeA[e] ?? 0;
      const b = tile.edgeB[e] ?? 0;
      const ax = originX + (tile.nodeX[a] ?? 0);
      const ay = originY + (tile.nodeY[a] ?? 0);
      const bx = originX + (tile.nodeX[b] ?? 0);
      const by = originY + (tile.nodeY[b] ?? 0);
      const mx = (ax + bx) / 2;
      const my = (ay + by) / 2;
      if (mx < minX || mx > maxX || my < minY || my > maxY) {
        continue;
      }
      const geometry = [ax, ay];
      const end = tile.vertexStart[e + 1] ?? 0;
      for (let v = tile.vertexStart[e] ?? 0; v < end; v++) {
        geometry.push(originX + (tile.vertexX[v] ?? 0), originY + (tile.vertexY[v] ?? 0));
      }
      geometry.push(bx, by);
      addEdge(graph, nodeId(a), nodeId(b), tile.kindFlags[e] ?? 0, geometry);
    }
  }
  return graph;
}

/** The nearest point on the graph to a place: on edge `edge`, at `position` along its polyline. */
export interface Snap {
  edge: number;
  /** Segment index plus the fraction along it, from 0 (node `a`) to the segment count (node `b`). */
  position: number;
  X: number;
  Y: number;
  distanceM: number;
}

/** The nearest point of any edge that `among` allows to `[lng, lat]`, or null if there's none. */
export function snapToGraph(graph: WalkGraph, lng: number, lat: number, among?: (edge: number) => boolean): Snap | null {
  const px = lngToGrid(lng);
  const py = latToGrid(lat);
  let best: Snap | null = null;
  let bestSq = Infinity;
  for (let edge = 0; edge < graph.edgeGeometry.length; edge++) {
    if (among !== undefined && !among(edge)) {
      continue;
    }
    const geometry = graph.edgeGeometry[edge] ?? [];
    for (let i = 0; i + 3 < geometry.length; i += 2) {
      const x0 = geometry[i] ?? 0;
      const y0 = geometry[i + 1] ?? 0;
      const dx = (geometry[i + 2] ?? 0) - x0;
      const dy = (geometry[i + 3] ?? 0) - y0;
      const lengthSq = dx * dx + dy * dy;
      const t = lengthSq === 0 ? 0 : Math.max(0, Math.min(1, ((px - x0) * dx + (py - y0) * dy) / lengthSq));
      const X = x0 + t * dx;
      const Y = y0 + t * dy;
      const distanceSq = (X - px) ** 2 + (Y - py) ** 2;
      if (distanceSq < bestSq) {
        bestSq = distanceSq;
        best = { edge, position: i / 2 + t, X, Y, distanceM: Math.sqrt(distanceSq) * graph.metersPerUnit };
      }
    }
  }
  return best;
}

/** Which network of joined paths each node is in, by number, and the number of the one with the most nodes. */
function networks(graph: WalkGraph): { of: Int32Array; largest: number } {
  const of = new Int32Array(graph.nodeX.length).fill(-1);
  let largest = 0;
  let most = 0;
  let count = 0;
  for (let first = 0; first < of.length; first++) {
    if (of[first] !== -1) {
      continue;
    }
    of[first] = count;
    const nodes = [first];
    // Grows as it's read.
    for (const node of nodes) {
      for (const edge of graph.adjacency[node] ?? []) {
        for (const next of [graph.edgeA[edge] ?? 0, graph.edgeB[edge] ?? 0]) {
          if (of[next] === -1) {
            of[next] = count;
            nodes.push(next);
          }
        }
      }
    }
    if (nodes.length > most) {
      most = nodes.length;
      largest = count;
    }
    count++;
  }
  return { of, largest };
}

/**
 * Where a walk starts and ends: the nearest points to both places on paths that join up.
 * The very nearest path can be cut off from the rest, such as one inside a station or a guarded garden,
 * so if theirs don't join, both are on the one network that's nearest to them in all, out of theirs and the largest.
 * If none is within `maxM` of both, it's each one's nearest.
 */
export function snapEnds(
  graph: WalkGraph,
  from: readonly [lng: number, lat: number],
  to: readonly [lng: number, lat: number],
  maxM: number,
): [Snap | null, Snap | null] {
  const nearest: [Snap | null, Snap | null] = [snapToGraph(graph, ...from), snapToGraph(graph, ...to)];
  const [start, end] = nearest;
  if (start === null || end === null) {
    return nearest;
  }
  const { of, largest } = networks(graph);
  const networkOf = (edge: number): number => of[graph.edgeA[edge] ?? 0] ?? -1;
  if (networkOf(start.edge) === networkOf(end.edge)) {
    return nearest;
  }
  let best = nearest;
  let bestM = Infinity;
  for (const network of new Set([networkOf(start.edge), networkOf(end.edge), largest])) {
    const inIt = (edge: number): boolean => networkOf(edge) === network;
    const a = snapToGraph(graph, ...from, inIt);
    const b = snapToGraph(graph, ...to, inIt);
    if (a !== null && b !== null && a.distanceM <= maxM && b.distanceM <= maxM && a.distanceM + b.distanceM < bestM) {
      best = [a, b];
      bestM = a.distanceM + b.distanceM;
    }
  }
  return best;
}

/** The point at a {@link Snap} position along a polyline. */
function pointAt(geometry: readonly number[], position: number): [number, number] {
  const last = geometry.length / 2 - 1;
  const i = Math.min(Math.floor(position), last - 1);
  const t = position - i;
  const x0 = geometry[2 * i] ?? 0;
  const y0 = geometry[2 * i + 1] ?? 0;
  return [x0 + t * ((geometry[2 * i + 2] ?? 0) - x0), y0 + t * ((geometry[2 * i + 3] ?? 0) - y0)];
}

/** The stretch of a polyline from one position to another (in either direction). */
function subGeometry(geometry: readonly number[], from: number, to: number): number[] {
  const out = pointAt(geometry, from);
  if (from <= to) {
    for (let v = Math.floor(from) + 1; v < to; v++) {
      out.push(geometry[2 * v] ?? 0, geometry[2 * v + 1] ?? 0);
    }
  } else {
    for (let v = Math.ceil(from) - 1; v > to; v--) {
      out.push(geometry[2 * v] ?? 0, geometry[2 * v + 1] ?? 0);
    }
  }
  out.push(...pointAt(geometry, to));
  return out;
}

/** The node at a snapped point: an end of its edge, or a new one that the edge is cut in two at. */
export function nodeOnEdge(graph: WalkGraph, { edge, position, X, Y }: Snap): number {
  const geometry = graph.edgeGeometry[edge] ?? [];
  const last = geometry.length / 2 - 1;
  const b = graph.edgeB[edge] ?? 0;
  if (position <= 0 || position >= last) {
    return position <= 0 ? graph.edgeA[edge] ?? 0 : b;
  }
  const node = addNode(graph, X, Y);
  addEdge(graph, node, b, graph.edgeFlags[edge] ?? 0, subGeometry(geometry, position, last));
  // What's left of it keeps its number.
  graph.edgeLengthM[edge] = (graph.edgeLengthM[edge] ?? 0) - (graph.edgeLengthM[graph.edgeLengthM.length - 1] ?? 0);
  graph.edgeGeometry[edge] = subGeometry(geometry, 0, position);
  graph.edgeB[edge] = node;
  graph.adjacency[node]?.push(edge);
  // A loop still starts from there.
  if (graph.edgeA[edge] !== b) {
    graph.adjacency[b] = (graph.adjacency[b] ?? []).filter((id) => id !== edge);
  }
  return node;
}

/**
 * Add the walk's start and end to the graph as nodes on their snapped edges,
 * each joined to both ends of its edge (and to each other, when on the same edge)
 * by the matching pieces of the edge. Returns their node ids.
 */
export function addEndpoints(graph: WalkGraph, start: Snap, end: Snap): { start: number; end: number } {
  const ids: number[] = [];
  for (const snap of [start, end]) {
    const geometry = graph.edgeGeometry[snap.edge] ?? [];
    const flags = graph.edgeFlags[snap.edge] ?? 0;
    const id = addNode(graph, snap.X, snap.Y);
    addEdge(graph, id, graph.edgeA[snap.edge] ?? 0, flags, subGeometry(geometry, snap.position, 0));
    addEdge(graph, id, graph.edgeB[snap.edge] ?? 0, flags, subGeometry(geometry, snap.position, geometry.length / 2 - 1));
    ids.push(id);
  }
  const [startId = 0, endId = 0] = ids;
  if (start.edge === end.edge) {
    const geometry = graph.edgeGeometry[start.edge] ?? [];
    addEdge(graph, startId, endId, graph.edgeFlags[start.edge] ?? 0, subGeometry(geometry, start.position, end.position));
  }
  return { start: startId, end: endId };
}

/** One tile of the walking manifest: what its tile is checked against. */
export interface WalkManifestTile {
  x: number;
  y: number;
  nodes: number;
  edges: number;
}

/** The walking manifest's tiles, keyed `"x/y"` (tiles not listed have no edges). */
export function parseWalkManifest(json: unknown): Map<string, WalkManifestTile> {
  if (typeof json !== "object" || json === null) {
    throw new Error("walk manifest: not an object");
  }
  const record = json as Record<string, unknown>;
  if (record["format"] !== "SLW1" || record["tileZoom"] !== TILE_ZOOM || record["coordZoom"] !== 31) {
    throw new Error("walk manifest: unsupported format");
  }
  return new Map(manifestTiles(json, ["x", "y", "nodes", "edges"]).map((tile) => [`${tile.x}/${tile.y}`, tile]));
}

/**
 * Decoded walking tiles kept in memory: a 6 by 6 walk area plus some panning.
 * The densest tile decodes to well under 1 MB of typed arrays.
 */
export const WALK_TILE_CACHE_CAPACITY = 48;

/** The walking data of one release. */
export interface WalkData {
  tiles: ReadonlyMap<string, WalkManifestTile>;
  version: string;
  cache: TileCache<WalkTile>;
}

/** Load `<dataUrl>manifest.json` and set up fetching its tiles, like the building data. */
export async function loadWalkData(
  dataUrl: string,
  fetchFn: Fetch = (url, init) => fetch(url, init),
  onMismatch?: () => void,
): Promise<WalkData> {
  const { text, version } = await fetchManifest(dataUrl, fetchFn);
  const tiles = parseWalkManifest(JSON.parse(text));
  const decode = checkedDecoder(
    [...tiles.values()],
    decodeWalkTile,
    (tile, entry) => tile.nodeX.length === entry.nodes && tile.edgeA.length === entry.edges,
    onMismatch,
  );
  const cache = new TileCache(versionedTileFetcher(dataUrl, version, fetchFn), WALK_TILE_CACHE_CAPACITY, decode);
  return { tiles, version, cache };
}

/** The graph over `area`, and how many of its tiles couldn't be loaded. */
export async function walkGraphForArea(data: WalkData, area: Bounds): Promise<{ graph: WalkGraph; failedTiles: number }> {
  const range = tileRange(area);
  const wanted: Array<Promise<WalkTile>> = [];
  for (let x = range.minX; x <= range.maxX; x++) {
    for (let y = range.minY; y <= range.maxY; y++) {
      if (data.tiles.has(`${x}/${y}`)) {
        wanted.push(data.cache.get(x, y));
      }
    }
  }
  const results = await Promise.allSettled(wanted);
  const tiles: WalkTile[] = [];
  for (const result of results) {
    if (result.status === "fulfilled") {
      tiles.push(result.value);
    }
  }
  return { graph: buildWalkGraph(tiles, area), failedTiles: wanted.length - tiles.length };
}

