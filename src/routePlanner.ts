import {
  chooseRoute,
  edgeShadeFromIndexes,
  findRoute,
  routeBounds,
  routeExposure,
  routeLine,
  MAX_WALK_M,
  SURE_DETOUR,
  SLICE_M,
  sliceAt,
  SLICE_S,
  WALK_SPEED_MPS,
  type EdgeShade,
  type Route,
  type ShadeStats,
  type RouteBounds,
  type RouteChoice,
  type RouteMode,
} from "./route";
import { createProjection } from "./projection";
import { bridgeChainNodes, buildingBases, treeBases, walkGroundFor, type WalkGround } from "./ground";
import { isSunUp, type FootprintCache } from "./shadow";
import { createShadowIndex, type IndexTerrain, type ShadowIndex } from "./shadowIndex";
import { MAX_DRAWN_SHADOW_M } from "./shadowProtocol";
import { projectEdges, StreetCover, usableEdges } from "./streetCover";
import { sunPosition, type SunPosition } from "./sun";
import { GROUND_FLOOR_M, TerrainField, type DecodedTerrainTile, type TerrainData } from "./terrainTiles";
import {
  buildingsForArea,
  heldTiles,
  tilesReaching,
  type BuildingData,
  type BuildingSource,
  type Bounds,
  type ReachTerrain,
  type TileCache,
  type TileExtent,
} from "./tileSource";
import { gridToLat, gridToLng, latToTileY, lngToTileX, TILE_UNITS } from "./tiles";
import { addClosedPaths, areasWith, type ClosedData } from "./closedAreas";
import { decksForArea, type DeckData, type DeckSource } from "./decks";
import { shedsForArea, type ShedData } from "./sheds";
import { treeReachManifest, treesForArea, type TreeData } from "./treeTiles";
import { addEndpoints, latToGrid, lngToGrid, snapEnds, walkGraphForArea, type WalkData, type WalkGraph } from "./walkGraph";

/** Plans one walk: loads the graph and shadows around it and picks the route (in the route worker). */

/** Farthest a start or end can be from the nearest walkable way, in meters. */
const MAX_SNAP_M = 250;

/** Most time slices (shadow indexes) computed, 4 hours; later ones reuse the last. */
const MAX_SLICES = 24;

/**
 * Longest walk that a detour over {@link SURE_DETOUR} can make, in meters: about the longest there can be without one.
 * Planning it takes about 2 s and 800 MB on a desktop, where 12 km takes 3 s and 1.3 GB.
 */
const LONGEST_DETOUR_M = 9000;

/**
 * The same two limits for a window of departures, which keeps more shadows at once:
 * a 6 km walk's 3 hours take 1.1 GB with a 30% detour, and 1.6 GB with 50%.
 */
const SURE_WINDOW_DETOUR = 0.3;
const LONGEST_WINDOW_DETOUR_M = 6500;

/** The most of a detour that a walk can have, when its shortest route, or the least that can be, is this long. */
export function allowedDetour(detour: number, shortestM: number, hasWindow: boolean): number {
  const [sure, longestM] = hasWindow ? [SURE_WINDOW_DETOUR, LONGEST_WINDOW_DETOUR_M] : [SURE_DETOUR, LONGEST_DETOUR_M];
  return Math.min(detour, Math.max(sure, longestM / Math.max(shortestM, 1) - 1));
}

/**
 * Longest departure window, in milliseconds (3 hours).
 * The planner clamps a longer one rather than refusing it,
 * so a client asking for more still gets an answer for the first 3 hours.
 */
export const MAX_WINDOW_MS = 3 * 60 * 60 * 1000;

export interface RoutePlanRequest {
  from: [lng: number, lat: number];
  to: [lng: number, lat: number];
  mode: RouteMode;
  /** Allowed extra length over the shortest route, as a fraction (0.3 is 30%). */
  detour: number;
  /** Departure time, in milliseconds since the epoch. */
  departureMs: number;
  /**
   * Also try later departures, every slice ({@link SLICE_S}) up to this many milliseconds after `departureMs`,
   * and plan the one whose route is most in the mode's target.
   * Absent or 0 for just `departureMs`; at most {@link MAX_WINDOW_MS}.
   */
  windowMs?: number;
  /** How much larger a later departure's share in the mode's target must be than the first's to be chosen, from 0 to 1: any larger when absent. */
  leastGain?: number;
  /** The visitor's walking speed, in meters per second: the usual one when absent. */
  speedMps?: number;
  /** Where the visitor has been inside a closed area, which the walk can then go through. */
  opened?: Array<[lng: number, lat: number]>;
}

/** One departure tried in a window, and the share of its route in the mode's target (sun or shade). */
export interface DepartureScore {
  departureMs: number;
  /** From 0 to 1. */
  targetFraction: number;
}

/** The departures a window tried, and which one the route is for. */
export interface RouteWindow {
  /** The chosen departure, in milliseconds since the epoch. */
  departureMs: number;
  /** Every departure tried, earliest first. */
  departures: DepartureScore[];
}

export type RoutePlan =
  | {
    type: "route";
    line: Array<[number, number]>;
    /** The shortest route's line, drawn for comparison; the same as `line` when the route is the shortest. */
    shortestLine: Array<[number, number]>;
    /** Shade per line segment, absent when only length is known. */
    exposure?: { chosen: number[]; shortest: number[] };
    lengthM: number;
    targetM: number;
    shortestLengthM: number;
    shortestTargetM: number;
    /**
     * Why the route is just the shortest, if it is: no building data, or the sun is down
     * (at departure without a window; with one, throughout the chosen departure's walk).
     */
    lengthOnly: "sunDown" | "noShadowData" | null;
    /** Present when the request had a window. */
    window?: RouteWindow;
    failedTiles: number;
    loadMs: number;
    routeMs: number;
    /** The detour planned for, when it's less than was asked for: see {@link allowedDetour}. */
    detourLimit?: number;
  }
  | { type: "none"; reason: string };

/**
 * Where one plan's time went, in milliseconds, for timing runs (`src/route.perf.ts`).
 * Tile reads and decodes land in whichever step first awaits them.
 */
export interface PlanTimings {
  /** Loading the walking graph and snapping the ends to it. */
  graphMs: number;
  /** The first, shortest route. */
  shortestMs: number;
  /** Reading the terrain tiles under the area and under the buildings and trees that can shade it, and making its ground. */
  terrainMs: number;
  /** Terrain tiles read. */
  terrainTiles: number;
  /** Finding the buildings and trees that shade each slice (and reading their tiles). */
  buildingsMs: number;
  /** Casting their shadows and indexing them ({@link createShadowIndex}). */
  shadowsMs: number;
  /** Shadow indexes built. */
  indexes: number;
  /** Edge shades computed from the indexes, and their time. */
  shade: ShadeStats;
  /** A* runs, without the edge shades. */
  searchMs: number;
  totalMs: number;
}

/** Zeroed {@link PlanTimings}. */
export function emptyTimings(): PlanTimings {
  return {
    graphMs: 0,
    shortestMs: 0,
    terrainMs: 0,
    terrainTiles: 0,
    buildingsMs: 0,
    shadowsMs: 0,
    indexes: 0,
    shade: { computed: 0, ms: 0, profiles: 0, profileMs: 0 },
    searchMs: 0,
    totalMs: 0,
  };
}

/**
 * How far a walk can stray to each side, as a share of the straight line between its ends: as far as an ellipse around them.
 * The few steps keep the same map loaded while the detour's slider moves.
 */
function strayShare(detour: number): number {
  const longest = [0.3, 0.5].find((step) => detour <= step) ?? Math.ceil(detour);
  return Math.sqrt((1 + longest) ** 2 - 1) / 2;
}

/** The area to load: the box around both ends plus a margin on each side, enough for the detour. */
export function walkArea(from: [number, number], to: [number, number], detour = 0): Bounds {
  const distanceM = straightDistanceM(from, to);
  const marginM = Math.max(300, strayShare(detour) * distanceM);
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

/**
 * The box around `edges` of `graph` and about two meters more, for loading the buildings that shade them, or null when there are none.
 */
export function edgeArea(graph: WalkGraph, edges: readonly number[]): Bounds | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const edge of edges) {
    const geometry = graph.edgeGeometry[edge] ?? [];
    for (let i = 0; i + 1 < geometry.length; i += 2) {
      const X = geometry[i] ?? 0;
      const Y = geometry[i + 1] ?? 0;
      minX = Math.min(minX, X);
      maxX = Math.max(maxX, X);
      minY = Math.min(minY, Y);
      maxY = Math.max(maxY, Y);
    }
  }
  if (minX > maxX) {
    return null;
  }
  // Grid Y grows southward. About two meters wider on each side, over the sides of sidewalks
  // and the small differences between the projections that shadows are measured in.
  const slackDeg = 2e-5;
  return {
    west: gridToLng(minX) - slackDeg,
    south: gridToLat(maxY) - slackDeg,
    east: gridToLng(maxX) + slackDeg,
    north: gridToLat(minY) + slackDeg,
  };
}

function straightDistanceM(from: [number, number], to: [number, number]): number {
  const lat = (from[1] + to[1]) / 2;
  const dx = (to[0] - from[0]) * 111_320 * Math.cos((lat * Math.PI) / 180);
  const dy = (to[1] - from[1]) * 111_320;
  return Math.hypot(dx, dy);
}

/**
 * What a plan leaves for the next one of the same walk (the user toggles Sun and Shade, moves the detour slider, or picks another time):
 * its graph, footprints, and ground, and, for the same departures and detour, the slices' shadows and edges' shade.
 * It keeps one walk only, and nothing made from data that partly failed to load. Start with {@link emptyMemo}.
 */
export interface PlanMemo {
  walk: WalkMemo | null;
}

export function emptyMemo(): PlanMemo {
  return { walk: null };
}

interface WalkMemo {
  /** The data and the ends it was made for. */
  key: readonly unknown[];
  graph: WalkGraph;
  ends: { start: number; end: number };
  footprints: FootprintCache;
  field: TerrainField | null;
  shade: ShadeMemo | null;
}

/** The slices' shadow indexes, from the first, as far as they were built, and the edges' shade read from them. */
export interface SliceShade {
  indexes: ShadowIndex[];
  shade: EdgeShade;
}

/** {@link SliceShade} with no slices yet. `stats` and `ground` are `edgeShadeFromIndexes`'s. */
export function sliceShade(graph: WalkGraph, stats: ShadeStats | null = null, ground: WalkGround | null = null): SliceShade {
  const indexes: ShadowIndex[] = [];
  return { indexes, shade: edgeShadeFromIndexes(graph, indexes, stats, ground) };
}

interface ShadeMemo {
  /** The request, sheds, and ground it was made for. */
  key: readonly unknown[];
  indexes: ShadowIndex[];
  /** A sidewalk's shade depends on the mode, as its sunnier or shadier side is walked. */
  shade: Record<RouteMode, EdgeShade>;
}

function sameKey(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
}

/**
 * How far a walk's streets can go outside {@link walkArea}, with room to spare, in meters:
 * each has its middle inside, and is at most 50 m long.
 */
const STREET_OVERHANG_M = 100;

/**
 * Plan a walk. `buildings` is null when there's no building data (shade can't be scored).
 * `checkpoint` runs between steps; when it resolves true, planning stops and this returns null.
 * `trees` adds street-tree shade when there's tree data (and building data),
 * and `sheds` the sidewalk sheds, in shade at any hour.
 * `deckSource` has those of viaducts and bridges, which shade walks and set the height of walks on them:
 * those near the walk are loaded before anything is worked out from them.
 * `timings`, when given, is filled in with where the time went.
 * `terrain`, when there's terrain data (and building data), casts the shadows in 3D on it (see {@link loadPlanTerrain}).
 * `memo`, when given, is read and updated, so planning the same walk again is faster; the plan is the same without it.
 */
export async function planRoute(
  walk: WalkData,
  buildings: BuildingData | null,
  request: RoutePlanRequest,
  checkpoint: () => Promise<boolean>,
  trees: TreeData | null = null,
  sheds: ShedData | null = null,
  timings: PlanTimings | null = null,
  terrain: TerrainData | null = null,
  memo: PlanMemo = emptyMemo(),
  deckSource: DeckSource | null = null,
  closed: ClosedData | null = null,
): Promise<RoutePlan | null> {
  const t = timings ?? emptyTimings();
  const stats = timings === null ? null : t.shade;
  const { from, to, mode, departureMs } = request;
  const sliceM = (request.speedMps ?? WALK_SPEED_MPS) * SLICE_S;
  const windowMs = Math.min(Math.max(request.windowMs ?? 0, 0), MAX_WINDOW_MS);
  if (straightDistanceM(from, to) > MAX_WALK_M) {
    return { type: "none", reason: `Too far: routes go up to ${MAX_WALK_M / 1000} km` };
  }
  const startMs = performance.now();
  // The shortest route is at least as long as the straight line.
  const mostDetour = allowedDetour(request.detour, straightDistanceM(from, to), windowMs > 0);
  const area = walkArea(from, to, mostDetour);
  const centerLat = (area.south + area.north) / 2;
  const centerLng = (area.west + area.east) / 2;
  const sliceDate = (slice: number): Date => new Date(departureMs + (slice + 0.5) * SLICE_S * 1000);
  const sunAt = (slice: number): SunPosition => sunPosition(sliceDate(slice), centerLat, centerLng);
  // The panel's instant: a single departure is "sun is down" by the sun at the departure itself,
  // not at the middle of its first slice (5 minutes later).
  const sunUpAtDeparture = isSunUp(sunPosition(new Date(departureMs), centerLat, centerLng));
  /**
   * The suns of the first `slices` slices of the walk, and of every later departure in the window;
   * none for a single departure with the sun down, which is routed by length only.
   */
  const sunsFor = (slices: number): SunPosition[] =>
    windowMs === 0 && !sunUpAtDeparture
      ? []
      : Array.from({ length: slices + Math.floor(windowMs / (SLICE_S * 1000)) }, (_, slice) => sunAt(slice));
  // The walk is at least as long as the straight line, so this many slices are needed at least.
  const fewestSlices = Math.min(MAX_SLICES, Math.ceil((straightDistanceM(from, to) * (1 + mostDetour) * 1.1) / sliceM));
  // Fetch the shade tiles while the walking tiles load, rather than after.
  // A tap with no walkable way nearby still fetches them, accepted as the cost of overlapping the loads.
  const walkAreaTiles = prefetchShadeTiles(buildings, trees, area, sunsFor(fewestSlices));
  const opened = closed === null ? [] : areasWith(closed, request.opened ?? [], area);
  // As one part, since the key is compared by its length.
  const openedKey = opened.map((it) => closed?.areas.indexOf(it)).join();
  const placeKey = [walk, buildings, trees, terrain, strayShare(mostDetour), ...from, ...to, openedKey === "" ? null : closed, openedKey];
  if (memo.walk !== null && !sameKey(memo.walk.key.slice(0, placeKey.length), placeKey)) {
    // Freed before this walk's own is made, rather than after.
    memo.walk = null;
  }
  const [foundDecks, startedGraph] = await Promise.all([
    deckSource?.near(area, STREET_OVERHANG_M + MAX_DRAWN_SHADOW_M),
    memo.walk === null ? walkGraphForArea(walk, area) : null,
  ]);
  const decks = foundDecks?.data ?? null;
  // The same object unless more of them were loaded.
  const walkKey = [...placeKey, decks];
  if (memo.walk !== null && !sameKey(memo.walk.key, walkKey)) {
    memo.walk = null;
  }
  let kept = memo.walk;
  let failedTiles = 0;
  const noRoute = (reason: string): RoutePlan => ({
    type: "none",
    reason: failedTiles > 0 ? "Walking data unavailable for part of this area" : reason,
  });
  if (kept === null) {
    const loaded = startedGraph ?? await walkGraphForArea(walk, area);
    failedTiles = loaded.failedTiles;
    addClosedPaths(loaded.graph, opened, area);
    const [start, end] = snapEnds(loaded.graph, from, to, MAX_SNAP_M);
    if (start === null || end === null || start.distanceM > MAX_SNAP_M || end.distanceM > MAX_SNAP_M) {
      return noRoute("No walkable way nearby");
    }
    kept = {
      key: walkKey,
      graph: loaded.graph,
      ends: addEndpoints(loaded.graph, start, end),
      footprints: new Map(),
      field: null,
      shade: null,
    };
    if (failedTiles === 0) {
      memo.walk = kept;
    }
  }
  const walkMemo = kept;
  const { graph, ends, footprints } = walkMemo;
  // The slices read mostly the same tiles, often more than the caches hold: keep them for this plan.
  const planTrees = trees === null ? null : { manifest: trees.manifest, tiles: heldTiles(trees.tiles) };
  // One origin for every slice, so they share the footprints.
  const reference = { lng: centerLng, lat: centerLat };
  const projection = createProjection(centerLng, centerLat);
  /** The ground, once loaded (before any slice is indexed); null without terrain data. */
  let planTerrain: PlanTerrain | null = null;
  const shortestStartMs = performance.now();
  t.graphMs = shortestStartMs - startMs;
  // A length-only walk is treated as fully shaded. Otherwise we remeasure this path at each departure.
  const shortest = findRoute(graph, ends.start, ends.end, mode, 0, () => 1);
  t.shortestMs = performance.now() - shortestStartMs;
  if (shortest === null) {
    return noRoute("No walking route found");
  }
  const detour = allowedDetour(request.detour, shortest.lengthM, windowMs > 0);
  const resultFor = (
    route: Route,
    direct: Route,
    lengthOnly: "sunDown" | "noShadowData" | null,
    loadMs: number,
    shade?: EdgeShade,
    window?: RouteWindow,
  ): RoutePlan => {
    const line = routeLine(graph, route);
    const chosen = shade === undefined || lengthOnly !== null ? undefined : routeExposure(graph, route, shade);
    return {
      type: "route",
      line,
      shortestLine: route === direct ? line : routeLine(graph, direct),
      ...(chosen === undefined || shade === undefined ? {} : {
        exposure: { chosen, shortest: route === direct ? chosen : routeExposure(graph, direct, shade) },
      }),
      lengthM: route.lengthM,
      targetM: route.targetM,
      shortestLengthM: direct.lengthM,
      shortestTargetM: direct.targetM,
      lengthOnly,
      failedTiles,
      loadMs,
      routeMs: performance.now() - startMs - loadMs,
      ...(detour < request.detour && lengthOnly === null ? { detourLimit: detour } : {}),
      ...(window === undefined ? {} : { window }),
    };
  };
  // Enough slices for the longest route allowed, with some slack.
  const slices = Math.min(MAX_SLICES, Math.ceil((shortest.lengthM * (1 + detour) * 1.1) / sliceM));
  const suns = sunsFor(slices);
  const stepMs = SLICE_S * 1000;
  const departures = Math.floor(windowMs / stepMs) + 1;
  const departureAt = (k: number): number => departureMs + k * stepMs;
  // In the dark, skip the terrain requests, detour search, and repeated comparisons of the same walk.
  // A window reaching daylight still needs its full search, even if the first departure is at night.
  if (buildings === null || (windowMs === 0 ? !sunUpAtDeparture : !suns.some(isSunUp))) {
    const window = windowMs === 0 ? undefined : {
      departureMs,
      departures: Array.from({ length: buildings === null ? 1 : departures }, (_, k) => ({
        departureMs: departureAt(k), targetFraction: targetFraction(shortest),
      })),
    };
    t.totalMs = performance.now() - startMs;
    return resultFor(shortest, shortest, buildings === null ? "noShadowData" : "sunDown", t.totalMs, undefined, window);
  }
  // Only the streets that a route within the detour can use need shade.
  const bounds = routeBounds(graph, ends.start, ends.end, shortest.lengthM * (1 + detour));
  const usable = usableEdges(graph, bounds);
  const usablePoints = projectEdges(graph, usable.edges, projection);
  const shadeArea = edgeArea(graph, usable.edges) ?? area;
  // The next plan tries these again. If they load, its decks are another object, so it uses nothing kept from this plan.
  failedTiles += foundDecks?.failedTiles ?? 0;
  const foundSheds = sheds === null ? [] : shedsForArea(sheds, shadeArea);
  /** The streets that any departure of the window can have got to by the end of one slice. */
  const coverOf = (slice: number): StreetCover => {
    // The first departure has walked farthest by then; it stays in its last slice from then on.
    const include = (i: number): boolean =>
      slice >= slices - 1 || sliceAt(usable.earliestM[i] as number, sliceM) <= slice;
    return new StreetCover(usablePoints, include, sunAt(slice), projection);
  };
  /** The building and tree shadows of one slice, and the sheds. */
  const shadowIndex = async (data: BuildingSource, slice: number): Promise<ShadowIndex> => {
    const sun = sunAt(slice);
    const buildingsStartMs = performance.now();
    const reach = planTerrain?.reach;
    const cover = coverOf(slice);
    const [found, foundTrees] = await Promise.all([
      buildingsForArea(data, shadeArea, sun, MAX_DRAWN_SHADOW_M, reach, cover),
      planTrees === null ? { trees: [], failedTiles: 0 } : treesForArea(planTrees, shadeArea, sun, MAX_DRAWN_SHADOW_M, reach, cover),
    ]);
    if (found.failedTiles + foundTrees.failedTiles > 0) {
      // Not kept, so that the next plan tries those tiles again.
      failedTiles += found.failedTiles + foundTrees.failedTiles;
      walkMemo.shade = null;
    }
    const shadowsStartMs = performance.now();
    t.buildingsMs += shadowsStartMs - buildingsStartMs;
    const index = createShadowIndex(found.buildings, sun, {
      maxShadowLengthM: MAX_DRAWN_SHADOW_M,
      reference,
      trees: { trees: foundTrees.trees, date: sliceDate(slice) },
      sheds: foundSheds,
      decks: decks === null || !isSunUp(sun) ? [] : decksForArea(decks, shadeArea, sun, MAX_DRAWN_SHADOW_M, planTerrain?.index.floorM),
      footprints,
      ...(planTerrain === null ? {} : { terrain: planTerrain.index }),
    });
    t.shadowsMs += performance.now() - shadowsStartMs;
    t.indexes += 1;
    return index;
  };
  // Every slice's tiles at once, rather than a round of requests for each slice the sun moves into new ones.
  if (await checkpoint()) {
    return null;
  }
  const shadeTiles = prefetchShadeTiles(buildings, trees, shadeArea, suns, walkAreaTiles);
  if (terrain !== null) {
    const terrainStartMs = performance.now();
    planTerrain = await loadPlanTerrain(terrain, buildings, trees, shadeArea, suns, { graph, edges: usable.edges, decks }, walkMemo.field);
    walkMemo.field = planTerrain?.field ?? null;
    // A missing field means no ground under the walk was available at all.
    failedTiles += planTerrain?.failedTiles ?? 1;
    t.terrainMs = performance.now() - terrainStartMs;
    t.terrainTiles = planTerrain?.tiles ?? 0;
    if (planTerrain !== null) {
      // The tiles whose shadows reach farther down onto lower ground.
      prefetchShadeTiles(buildings, trees, shadeArea, suns, shadeTiles, planTerrain.reach);
    }
  }
  // After `addEndpoints`, so the ground has the walk's own start and end.
  const walkGround = planTerrain === null ? null : walkGroundFor(graph, planTerrain.field, decks);
  // The speed too: a slice has only the shadows over the streets a walk can have got to by its end.
  const shadeKey = [departureMs, windowMs, detour, sliceM, sheds, stats, planTerrain?.field];
  if (walkMemo.shade === null || !sameKey(walkMemo.shade.key, shadeKey)) {
    const made: ShadowIndex[] = [];
    const shadeFor = (target: RouteMode): EdgeShade => edgeShadeFromIndexes(graph, made, stats, walkGround, target);
    walkMemo.shade = { key: shadeKey, indexes: made, shade: { sun: shadeFor("sun"), shade: shadeFor("shade") } };
  }
  const { indexes } = walkMemo.shade;
  const memoShade = walkMemo.shade.shade[mode];
  const paced = (shade: EdgeShade): EdgeShade => Object.assign(shade, { sliceM });
  const indexedShade = paced((edge, slice) => memoShade(edge, slice));
  if (await checkpoint()) {
    return null;
  }
  const planBuildings = { manifest: buildings.manifest, tiles: heldTiles(buildings.tiles) };
  if (windowMs > 0) {
    let indexMs = 0;
    const indexAt = async (slice: number): Promise<ShadowIndex> => {
      const sun = sunAt(slice);
      if (!isSunUp(sun)) {
        // All shade, with no buildings to load or shadows to cast.
        return createShadowIndex([], sun, { reference });
      }
      const indexStartMs = performance.now();
      const index = await shadowIndex(planBuildings, slice);
      indexMs += performance.now() - indexStartMs;
      return index;
    };
    const graphMs = performance.now() - startMs;
    const result = await chooseDeparture(
      graph, ends.start, ends.end, mode, detour, { departures, stepSlices: 1, slices }, indexAt, checkpoint,
      { indexes, shade: indexedShade }, bounds, shortest, request.leastGain,
    );
    if (result === null) {
      return null;
    }
    t.totalMs = performance.now() - startMs;
    t.searchMs = t.totalMs - graphMs - indexMs - t.shade.ms;
    const { choice } = result;
    const loadMs = graphMs + indexMs;
    const shade = paced((edge, slice) => indexedShade(edge, result.best + Math.min(slice, slices - 1)));
    return resultFor(choice.route, choice.shortest, result.sunDown ? "sunDown" : null, loadMs, shade, {
      departureMs: departureAt(result.best),
      departures: result.fractions.map((targetFraction, k) => ({ departureMs: departureAt(k), targetFraction })),
    });
  }
  for (let slice = indexes.length; slice < slices; slice++) {
    indexes.push(await shadowIndex(planBuildings, slice));
  }
  const loadMs = performance.now() - startMs;
  const choice = await chooseRoute(graph, ends.start, ends.end, mode, detour, indexedShade, checkpoint, bounds, shortest);
  if (choice === null) {
    return null;
  }
  t.totalMs = performance.now() - startMs;
  t.searchMs = t.totalMs - loadMs - t.shade.ms;
  return resultFor(choice.route, choice.shortest, null, loadMs, indexedShade);
}

/** The keys (`x/y`) of the tiles a prefetch started, for each tile cache it filled. */
export interface StartedTiles {
  buildings: ReadonlySet<string>;
  trees: ReadonlySet<string>;
}

const NO_TILES: StartedTiles = { buildings: new Set(), trees: new Set() };

/**
 * Start fetching the building and tree tiles whose shadows reach `area` under any of `suns`, all at once,
 * so the slices' shadow indexes find them loaded or in flight.
 * Only as many as each tile cache holds, earliest sun first, so none pushes out a tile a slice still needs.
 * `seed` is what an earlier call on the same caches started: it counts toward the capacity,
 * so the calls together never exceed it, and the result includes it.
 * A request superseded while it loads may already have prefetched tiles, for later departures too.
 * Failures are left to the slices' own loads, which count them.
 * `reach` lengthens the shadows by the ground's drop, as the slices find them in 3D.
 */
export function prefetchShadeTiles(
  buildings: BuildingData | null,
  trees: TreeData | null,
  area: Bounds,
  suns: readonly SunPosition[],
  seed: StartedTiles = NO_TILES,
  reach?: ReachTerrain,
): StartedTiles {
  if (buildings === null) {
    return seed;
  }
  return {
    buildings: prefetchTiles(buildings.tiles, buildings.manifest, area, suns, seed.buildings, reach),
    trees: trees === null ? seed.trees : prefetchTiles(trees.tiles, treeReachManifest(trees), area, suns, seed.trees, reach),
  };
}

function prefetchTiles<T>(
  cache: TileCache<T>,
  manifest: { maxHeightM: number; tiles: readonly TileExtent[] },
  area: Bounds,
  suns: readonly SunPosition[],
  seed: ReadonlySet<string>,
  reach: ReachTerrain | undefined,
): ReadonlySet<string> {
  const started = new Set(seed);
  const wanted = new Map<string, TileExtent>();
  for (const sun of suns) {
    const reaching = tilesReaching(manifest, area, sun, MAX_DRAWN_SHADOW_M, reach);
    const added = reaching.filter((tile) => !started.has(`${tile.x}/${tile.y}`));
    if (started.size + added.length > cache.capacity) {
      // Stop, not skip, so the kept suns are the earliest.
      break;
    }
    for (const tile of added) {
      started.add(`${tile.x}/${tile.y}`);
      wanted.set(`${tile.x}/${tile.y}`, tile);
    }
  }
  for (const tile of wanted.values()) {
    cache.get(tile.x, tile.y).catch(() => undefined);
  }
  return started;
}

/** Share of a route in the mode's target, from 0 to 1. */
function targetFraction(route: Route): number {
  return route.lengthM === 0 ? 0 : route.targetM / route.lengthM;
}

/** Departures to try, `stepSlices` slices apart, and the slices of shade each walk needs. */
export interface DepartureSteps {
  departures: number;
  stepSlices: number;
  slices: number;
}

/** The best departure of a window, by the share of its route in the mode's target. */
export interface DepartureChoice {
  /** Which departure, counting from 0. */
  best: number;
  choice: RouteChoice;
  /** {@link targetFraction} of each departure's route, earliest first. */
  fractions: number[];
  /** Whether the sun is down in every slice of the chosen departure's walk. */
  sunDown: boolean;
}

/**
 * Route each departure of a window and pick the one most in the mode's target,
 * ties going to the earliest.
 * Departure `k` leaves `k * stepSlices` slices after the first,
 * so its slice `j` has the sun of the first's slice `k * stepSlices + j`:
 * `indexAt(slice)` builds that slice's shadow index once,
 * and every departure shares it and its per-edge shade cache.
 * A sun-down slice should be an all-shade index ({@link createShadowIndex} gives one).
 * A departure with the sun down throughout its walk is routed by length only, like a single sun-down one.
 * `checkpoint` runs before each departure and between A* runs;
 * when it resolves true, this stops and returns null.
 * `shared`, when given, is the slices' shade made so far, which this adds to.
 * `bounds` and `shortest` are the walk's bounds and shortest path, when known already.
 * The first departure is kept unless the best one's share is at least `leastGain` more.
 */
export async function chooseDeparture(
  graph: WalkGraph,
  start: number,
  end: number,
  mode: RouteMode,
  detour: number,
  steps: DepartureSteps,
  indexAt: (slice: number) => Promise<ShadowIndex>,
  checkpoint: () => Promise<boolean>,
  shared: SliceShade = sliceShade(graph),
  bounds: RouteBounds | null = null,
  shortest: Route | null = null,
  leastGain = 0,
): Promise<DepartureChoice | null> {
  const { departures, stepSlices, slices } = steps;
  const { indexes } = shared;
  const fractions: number[] = [];
  let first: DepartureChoice | null = null;
  let best: DepartureChoice | null = null;
  for (let k = 0; k < departures; k++) {
    if (k > 0 && await checkpoint()) {
      return null;
    }
    const offset = k * stepSlices;
    while (indexes.length < offset + slices) {
      indexes.push(await indexAt(indexes.length));
    }
    const sunDown = indexes.slice(offset, offset + slices).every((index) => index.allShade);
    // Past the last slice, keep its shade, as a single departure does.
    const shade: EdgeShade = Object.assign(
      (edge: number, slice: number) => shared.shade(edge, offset + Math.min(slice, slices - 1)),
      { sliceM: shared.shade.sliceM ?? SLICE_M },
    );
    const choice = await chooseRoute(graph, start, end, mode, sunDown ? 0 : detour, shade, checkpoint, bounds, shortest);
    if (choice === null) {
      return null;
    }
    const fraction = targetFraction(choice.route);
    fractions.push(fraction);
    if (best === null || fraction > targetFraction(best.choice.route)) {
      best = { best: k, choice, fractions, sunDown };
    }
    first ??= best;
  }
  if (first !== null && best !== null && targetFraction(best.choice.route) - targetFraction(first.choice.route) < leastGain) {
    return first;
  }
  return best;
}

/** A plan's ground: what its shadow indexes, its tile reach, and its edges' ground need. */
export interface PlanTerrain {
  field: TerrainField;
  index: IndexTerrain;
  reach: ReachTerrain;
  /** Terrain tiles read. */
  tiles: number;
  /** Terrain tiles that failed to load and weren't in the earlier plan's ground either. */
  failedTiles: number;
}

/** A terrain tile's address as one number (zoom 15 has 2^15 tiles a side). */
function terrainKey(x: number, y: number): number {
  return y * 65536 + x;
}

/**
 * Read the terrain a plan needs, and make its ground: the tiles under `area`, whose lowest ground is the floor
 * that bounds how far shadows can reach down onto it,
 * then the tiles under every building and tree tile whose shadows reach `area` under any of `suns`,
 * lengthened by their highest ground's drop to that floor (for those buildings' and trees' own bases),
 * and the tiles high enough to shade `area` themselves.
 * Null when no terrain under `area` could be read: the plan's shadows are then flat.
 * A tile that fails to load leaves its ground unknown, and what stands there casts its flat shadow.
 * With `streets`, the ones the plan can use, the terrain under both ends of their bridges is read too, wherever they are,
 * since a bridge's height is taken from its ends, and a bridge lower than the area's ground lowers the floor.
 * So all the ground the plan reads is loaded where there is any, and a field with more tiles gives the same plan.
 * `previous`, an earlier plan's field, is used again when it has every tile read, with all that was worked out on it.
 */
export async function loadPlanTerrain(
  terrain: TerrainData,
  buildings: BuildingData,
  trees: TreeData | null,
  area: Bounds,
  suns: readonly SunPosition[],
  streets: { graph: WalkGraph; edges: readonly number[]; decks?: DeckData | null } | null = null,
  previous: TerrainField | null = null,
): Promise<PlanTerrain | null> {
  const listed = new Map(terrain.manifest.tiles.map((tile) => [terrainKey(tile.x, tile.y), tile]));
  const loaded = new Map<number, DecodedTerrainTile>();
  const failed = new Set<number>();
  const load = async (wanted: Iterable<{ x: number; y: number }>): Promise<void> => {
    const fresh = [...wanted].filter(({ x, y }) => listed.has(terrainKey(x, y)) && !loaded.has(terrainKey(x, y)));
    const results = await Promise.allSettled(fresh.map(({ x, y }) => terrain.tiles.get(x, y)));
    results.forEach((result, i) => {
      const { x, y } = fresh[i] as { x: number; y: number };
      // A tile that fails now may still be in the earlier plan's field, whose ground must count toward the floor if it's used again.
      const tile = result.status === "fulfilled" ? result.value : previous?.tileAt(x, y);
      if (tile !== undefined) {
        loaded.set(terrainKey(x, y), tile);
        failed.delete(terrainKey(x, y));
      } else {
        failed.add(terrainKey(x, y));
      }
    });
  };
  const under: Array<{ x: number; y: number }> = [];
  for (let y = latToTileY(area.north); y <= latToTileY(area.south); y++) {
    for (let x = lngToTileX(area.west); x <= lngToTileX(area.east); x++) {
      under.push({ x, y });
    }
  }
  if (streets !== null) {
    const { graph, edges } = streets;
    for (const node of bridgeChainNodes(graph, edges)) {
      under.push({ x: Math.floor((graph.nodeX[node] ?? 0) / TILE_UNITS), y: Math.floor((graph.nodeY[node] ?? 0) / TILE_UNITS) });
    }
  }
  await load(under);
  // Grid Y grows southward.
  const floor = new TerrainField(loaded.values()).rangeIn({
    minX: lngToGrid(area.west),
    minY: latToGrid(area.north),
    maxX: lngToGrid(area.east),
    maxY: latToGrid(area.south),
  });
  if (floor === null) {
    return null;
  }
  let field = new TerrainField(loaded.values());
  const deckM = streets === null ? Infinity : walkGroundFor(streets.graph, field, streets.decks ?? null).lowestDeckM(streets.edges);
  const floorM = Math.min(floor.minM, deckM);
  const reach: ReachTerrain = {
    floorM,
    tileTopM: (x, y) => {
      const tile = listed.get(terrainKey(x, y));
      return tile === undefined ? NaN : Math.max(tile.maxDm / 10, GROUND_FLOOR_M);
    },
    buildingBases: (tile) => buildingBases(tile, field),
    treeBases: (tile) => treeBases(tile, field),
  };
  // Ground high enough to shade the area itself, taken as something of no height standing on each tile's highest ground.
  const hills = {
    maxHeightM: 0,
    tiles: terrain.manifest.tiles.map(({ x, y }) => ({ x, y, minX: 0, minY: 0, maxX: TILE_UNITS - 1, maxY: TILE_UNITS - 1 })),
  };
  const shading = new Map<number, { x: number; y: number }>();
  for (const sun of suns) {
    const reaching = [
      ...tilesReaching(hills, area, sun, MAX_DRAWN_SHADOW_M, reach),
      ...tilesReaching(buildings.manifest, area, sun, MAX_DRAWN_SHADOW_M, reach),
      ...(trees === null ? [] : tilesReaching(treeReachManifest(trees), area, sun, MAX_DRAWN_SHADOW_M, reach)),
    ];
    for (const tile of reaching) {
      // A building that pokes into the next tile over stands on that tile's ground too.
      for (let y = tile.y + Math.floor(tile.minY / TILE_UNITS); y <= tile.y + Math.floor(tile.maxY / TILE_UNITS); y++) {
        for (let x = tile.x + Math.floor(tile.minX / TILE_UNITS); x <= tile.x + Math.floor(tile.maxX / TILE_UNITS); x++) {
          shading.set(terrainKey(x, y), { x, y });
        }
      }
    }
  }
  await load(shading.values());
  field = previous !== null && previous.hasAll(loaded.values()) ? previous : new TerrainField(loaded.values());
  return { field, index: { ground: field, floorM, deckM, caster: field }, reach, tiles: loaded.size, failedTiles: failed.size };
}
