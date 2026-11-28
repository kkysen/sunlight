import {
  chooseRoute,
  edgeShadeFromIndexes,
  findRoute,
  routeLine,
  SLICE_M,
  SLICE_S,
  type EdgeShade,
  type RouteMode,
} from "./route";
import { isSunUp } from "./shadow";
import { createShadowIndex, type ShadowIndex } from "./shadowIndex";
import { MAX_DRAWN_SHADOW_M } from "./shadowProtocol";
import { sunPosition } from "./sun";
import { buildingsForArea, type BuildingData, type Bounds } from "./tileSource";
import { addEndpoints, snapToGraph, walkGraphForArea, type WalkData } from "./walkGraph";

/** Plans one walk: loads the graph and shadows around it and picks the route (in the route worker). */

/** Longest straight-line walk planned, in meters (the area stays within about 8 by 8 tiles). */
export const MAX_WALK_M = 6000;

/** Farthest a start or end can be from the nearest walkable way, in meters. */
const MAX_SNAP_M = 250;

/** Most time slices (shadow indexes) computed; later ones reuse the last. */
const MAX_SLICES = 12;

export interface RoutePlanRequest {
  from: [lng: number, lat: number];
  to: [lng: number, lat: number];
  mode: RouteMode;
  /** Allowed extra length over the shortest route, as a fraction (0.3 is 30%). */
  detour: number;
  /** Departure time, in milliseconds since the epoch. */
  departureMs: number;
}

export type RoutePlan =
  | {
    type: "route";
    line: Array<[number, number]>;
    lengthM: number;
    targetM: number;
    shortestLengthM: number;
    shortestTargetM: number;
    /** Why the route is just the shortest, if it is: the sun is down at departure, or no building data. */
    lengthOnly: "sunDown" | "noShadowData" | null;
    failedTiles: number;
    loadMs: number;
    routeMs: number;
  }
  | { type: "none"; reason: string };

/**
 * The area to load: the box around both ends plus a margin on each side,
 * enough for a detour of 30% (which can stray about 0.4 times the distance sideways).
 */
export function walkArea(from: [number, number], to: [number, number]): Bounds {
  const distanceM = straightDistanceM(from, to);
  const marginM = Math.max(300, 0.4 * distanceM);
  const lat = (from[1] + to[1]) / 2;
  const dLat = marginM / 111_320;
  const dLng = dLat / Math.cos((lat * Math.PI) / 180);
  return {
    west: Math.min(from[0], to[0]) - dLng,
    south: Math.min(from[1], to[1]) - dLat,
    east: Math.max(from[0], to[0]) + dLng,
    north: Math.max(from[1], to[1]) + dLat,
  };
}

function straightDistanceM(from: [number, number], to: [number, number]): number {
  const lat = (from[1] + to[1]) / 2;
  const dx = (to[0] - from[0]) * 111_320 * Math.cos((lat * Math.PI) / 180);
  const dy = (to[1] - from[1]) * 111_320;
  return Math.hypot(dx, dy);
}

/**
 * Plan a walk. `buildings` is null when there's no building data (shade can't be scored).
 * `checkpoint` runs between steps; when it resolves true, planning stops and this returns null.
 */
export async function planRoute(
  walk: WalkData,
  buildings: BuildingData | null,
  request: RoutePlanRequest,
  checkpoint: () => Promise<boolean>,
): Promise<RoutePlan | null> {
  const { from, to, mode, detour, departureMs } = request;
  if (straightDistanceM(from, to) > MAX_WALK_M) {
    return { type: "none", reason: `Too far: routes go up to ${MAX_WALK_M / 1000} km` };
  }
  const startMs = performance.now();
  const area = walkArea(from, to);
  const { graph, failedTiles } = await walkGraphForArea(walk, area);
  const start = snapToGraph(graph, ...from);
  const end = snapToGraph(graph, ...to);
  if (start === null || end === null || start.distanceM > MAX_SNAP_M || end.distanceM > MAX_SNAP_M) {
    return { type: "none", reason: "No walkable way nearby" };
  }
  const ends = addEndpoints(graph, start, end);
  const centerLat = (area.south + area.north) / 2;
  const centerLng = (area.west + area.east) / 2;
  const sunAt = (slice: number): ReturnType<typeof sunPosition> =>
    sunPosition(new Date(departureMs + (slice + 0.5) * SLICE_S * 1000), centerLat, centerLng);
  const lengthOnly = buildings === null ? "noShadowData" : isSunUp(sunAt(0)) ? null : "sunDown";
  const shortest = findRoute(graph, ends.start, ends.end, mode, 0, () => 0);
  if (shortest === null) {
    return { type: "none", reason: "No walking route found" };
  }
  let shade: EdgeShade = () => 1;
  if (lengthOnly === null && buildings !== null) {
    if (await checkpoint()) {
      return null;
    }
    // Enough slices for the longest route allowed, with some slack.
    const slices = Math.min(MAX_SLICES, Math.ceil((shortest.lengthM * (1 + detour) * 1.1) / SLICE_M));
    const indexes: ShadowIndex[] = [];
    for (let slice = 0; slice < slices; slice++) {
      const sun = sunAt(slice);
      const found = await buildingsForArea(buildings, area, sun, MAX_DRAWN_SHADOW_M);
      indexes.push(createShadowIndex(found.buildings, sun, { maxShadowLengthM: MAX_DRAWN_SHADOW_M }));
    }
    shade = edgeShadeFromIndexes(graph, indexes);
  }
  const loadMs = performance.now() - startMs;
  const choice = await chooseRoute(graph, ends.start, ends.end, mode, lengthOnly === null ? detour : 0, shade, checkpoint);
  if (choice === null) {
    return null;
  }
  return {
    type: "route",
    line: routeLine(graph, choice.route),
    lengthM: choice.route.lengthM,
    targetM: choice.route.targetM,
    shortestLengthM: choice.shortest.lengthM,
    shortestTargetM: choice.shortest.targetM,
    lengthOnly,
    failedTiles,
    loadMs,
    routeMs: performance.now() - startMs - loadMs,
  };
}
