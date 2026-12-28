import { fetchManifest, type Bounds, type Fetch } from "./tileSource";
import { addEdge, addNode, latToGrid, lngToGrid, nodeOnEdge, snapToGraph, type WalkGraph } from "./walkGraph";

/**
 * Areas that OpenStreetMap has as closed to the public, from `pipeline/closed_build.py` (`data/walk/closed.json`),
 * which walks go through once the visitor's own location has been inside (`src/openedAreas.ts`).
 */

export type LngLat = [lng: number, lat: number];

export interface ClosedArea {
  /** Where a visitor is inside it, and near no path that's open: polygons of an outer ring and then its holes, not closed. */
  inside: LngLat[][][];
  paths: Array<{ flags: number; points: LngLat[] }>;
  /** The points of `paths` where an open path is. */
  joins: LngLat[];
  /** The area whose gate leads out of this one, by its place in the list, if no open path does. */
  through: number | null;
  bounds: Bounds;
}

export interface ClosedData {
  version: string;
  areas: ClosedArea[];
}

/** How far a closed path may end from the open one it joins, in meters: `JOIN_M` in `closed_build.py`, and some for rounding. */
const JOIN_M = 4;

function decodePoints(deltas: unknown, least: number): LngLat[] {
  if (!Array.isArray(deltas) || deltas.length < 2 * least || deltas.length % 2 !== 0 || !deltas.every(Number.isSafeInteger)) {
    throw new Error("closed areas: malformed points");
  }
  const points: LngLat[] = [];
  let x = 0;
  let y = 0;
  for (let i = 0; i < deltas.length; i += 2) {
    x += deltas[i] as number;
    y += deltas[i + 1] as number;
    points.push([x / 1e5, y / 1e5]);
  }
  return points;
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error("closed areas: not a list");
  }
  return value;
}

function decodeArea(value: unknown): ClosedArea {
  if (typeof value !== "object" || value === null) {
    throw new Error("closed areas: malformed area");
  }
  const record = value as Record<string, unknown>;
  const inside = list(record["inside"]).map((rings) => list(rings).map((ring) => decodePoints(ring, 3)));
  const paths = list(record["paths"]).map((path) => {
    const [flags, ...deltas] = list(path);
    if (!Number.isSafeInteger(flags)) {
      throw new Error("closed areas: malformed path");
    }
    return { flags: flags as number, points: decodePoints(deltas, 2) };
  });
  const bounds = { west: Infinity, south: Infinity, east: -Infinity, north: -Infinity };
  for (const points of [...inside.flat(), ...paths.map((path) => path.points)]) {
    for (const [lng, lat] of points) {
      bounds.west = Math.min(bounds.west, lng);
      bounds.east = Math.max(bounds.east, lng);
      bounds.south = Math.min(bounds.south, lat);
      bounds.north = Math.max(bounds.north, lat);
    }
  }
  const through = record["through"];
  if (through !== null && !Number.isSafeInteger(through)) {
    throw new Error("closed areas: malformed area");
  }
  return { inside, paths, joins: decodePoints(record["joins"], 0), through: through as number | null, bounds };
}

export function parseClosedAreas(json: unknown): ClosedArea[] {
  if (typeof json !== "object" || json === null || (json as Record<string, unknown>)["format"] !== "closed-1") {
    throw new Error("closed areas: unsupported format");
  }
  return list((json as Record<string, unknown>)["areas"]).map(decodeArea);
}

/** The closed areas of the walking data at `dataUrl`, whose manifest names their file's version: none if it's from before them. */
export async function loadClosedAreas(dataUrl: string, fetchFn: Fetch): Promise<ClosedData> {
  const { text } = await fetchManifest(dataUrl, fetchFn);
  const manifest: unknown = JSON.parse(text);
  const version = typeof manifest === "object" && manifest !== null ? (manifest as Record<string, unknown>)["closed"] : undefined;
  if (typeof version !== "string") {
    return { version: "", areas: [] };
  }
  const response = await fetchFn(`${dataUrl}closed.json?v=${version}`);
  if (!response.ok) {
    throw new Error(`closed.json: HTTP ${response.status}`);
  }
  return { version, areas: parseClosedAreas(await response.json()) };
}

function isWithin(area: ClosedArea, [lng, lat]: Readonly<LngLat>): boolean {
  const { west, south, east, north } = area.bounds;
  if (lng < west || lng > east || lat < south || lat > north) {
    return false;
  }
  return area.inside.some((rings) => {
    let within = false;
    for (const ring of rings) {
      let previous = ring[ring.length - 1];
      for (const point of ring) {
        if (previous !== undefined && (point[1] > lat) !== (previous[1] > lat)
          && lng < point[0] + ((lat - point[1]) / (previous[1] - point[1])) * (previous[0] - point[0])) {
          within = !within;
        }
        previous = point;
      }
    }
    return within;
  });
}

/** The closed area a place is inside, or null. No two overlap. */
export function closedAreaAt(data: ClosedData, point: Readonly<LngLat>): ClosedArea | null {
  return data.areas.find((area) => isWithin(area, point)) ?? null;
}

/** The areas near `near` that have any of `points` inside, and the ones on their ways out, in the data's order. */
export function areasWith(data: ClosedData, points: ReadonlyArray<Readonly<LngLat>>, near: Bounds): ClosedArea[] {
  const opened = new Set<ClosedArea>();
  for (const area of data.areas) {
    const { west, south, east, north } = area.bounds;
    if (west <= near.east && east >= near.west && south <= near.north && north >= near.south
      && points.some((point) => isWithin(area, point))) {
      for (let next: ClosedArea | undefined = area; next !== undefined && !opened.has(next);) {
        opened.add(next);
        next = next.through === null ? undefined : data.areas[next.through];
      }
    }
  }
  return data.areas.filter((area) => opened.has(area));
}

/** Adds the areas' paths to the graph over `area`, joined to its own where they meet, and to each other. */
export function addClosedPaths(graph: WalkGraph, areas: readonly ClosedArea[], area: Bounds): void {
  const added = new Set<number>();
  const nodes = new Map<string, number>();
  const nodeAt = ([lng, lat]: LngLat): number => {
    const key = `${lng},${lat}`;
    const id = nodes.get(key) ?? addNode(graph, lngToGrid(lng), latToGrid(lat));
    nodes.set(key, id);
    return id;
  };
  for (const { flags, points } of areas.flatMap(({ paths }) => paths)) {
    const [first, last] = [points[0] as LngLat, points[points.length - 1] as LngLat];
    const lng = (first[0] + last[0]) / 2;
    const lat = (first[1] + last[1]) / 2;
    // The same edges as `buildWalkGraph` keeps.
    if (lng >= area.west && lng <= area.east && lat >= area.south && lat <= area.north) {
      const geometry = points.flatMap((point) => [lngToGrid(point[0]), latToGrid(point[1])]);
      added.add(addEdge(graph, nodeAt(first), nodeAt(last), flags, geometry));
    }
  }
  const isOpen = (edge: number): boolean => !added.has(edge);
  for (const [lng, lat] of areas.flatMap(({ joins }) => joins)) {
    const node = nodes.get(`${lng},${lat}`);
    if (node === undefined) {
      continue;
    }
    const snap = snapToGraph(graph, lng, lat, isOpen);
    if (snap === null || snap.distanceM > JOIN_M) {
      continue;
    }
    const other = nodeOnEdge(graph, snap);
    added.add(addEdge(graph, node, other, graph.edgeFlags[snap.edge] ?? 0, [
      graph.nodeX[node] ?? 0, graph.nodeY[node] ?? 0, graph.nodeX[other] ?? 0, graph.nodeY[other] ?? 0,
    ]));
  }
}
