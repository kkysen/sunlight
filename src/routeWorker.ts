import { loadClosedAreas } from "./closedAreas";
import { loadDeckSource, type DeckSource } from "./decks";
import { dataFetch, recordFirstView } from "./firstView";
import { emptyMemo, planRoute } from "./routePlanner";
import { isRouteCancel, isRouteRequest, type RouteRequest, type RouteResponse } from "./routeProtocol";
import { loadShedData, shedDataSource, type ShedData } from "./sheds";
import { loadTerrainData, type TerrainData } from "./terrainTiles";
import { loadBuildingData, releaseSource, ROUTE_TILE_CACHE_CAPACITY, type BuildingData } from "./tileSource";
import { loadTreeData, type TreeData } from "./treeTiles";
import { loadWalkData, type WalkData } from "./walkGraph";

/**
 * Web Worker that loads the walking graph and shadows around a walk and picks its route,
 * off the main thread so the map stays smooth.
 * Like the shadow worker, only the latest request matters:
 * a request superseded while it loads, between A* runs, or between a window's departures is dropped.
 */

/** Where CI puts the data release's walking tiles; locally, a symlink (see `.gitignore`). */
const WALK_URL = `${import.meta.env.BASE_URL}data/walk/`;
const BUILDINGS_URL = `${import.meta.env.BASE_URL}data/buildings/`;
const TREES_URL = `${import.meta.env.BASE_URL}data/trees/`;
const SHEDS_URL = `${import.meta.env.BASE_URL}data/sheds/`;
const TERRAIN_URL = `${import.meta.env.BASE_URL}data/terrain/`;
const DECKS_URL = `${import.meta.env.BASE_URL}data/decks/`;

// Each is rechecked for a new data release (see `releaseSource`), and retried after a failure on the next request.
const walkData = releaseSource((onMismatch) => loadWalkData(WALK_URL, dataFetch, onMismatch));
const buildingData = releaseSource((onMismatch) =>
  loadBuildingData(BUILDINGS_URL, dataFetch, ROUTE_TILE_CACHE_CAPACITY, onMismatch),
);
const treeData = releaseSource((onMismatch) => loadTreeData(TREES_URL, dataFetch, ROUTE_TILE_CACHE_CAPACITY, onMismatch));
const shedData = shedDataSource((nowMs) => loadShedData(SHEDS_URL, dataFetch, nowMs));
const terrainData = releaseSource((onMismatch) =>
  loadTerrainData(TERRAIN_URL, dataFetch, ROUTE_TILE_CACHE_CAPACITY, onMismatch),
);
const closedData = releaseSource(() => loadClosedAreas(WALK_URL, dataFetch));
const deckData = releaseSource((onMismatch) => loadDeckSource(DECKS_URL, dataFetch, onMismatch));

/**
 * Start every load together, so the first route waits for one round of requests instead of six in a row.
 * The worker starts on the first route, so browsing shadows alone doesn't load routing data.
 * The walk, building, tree, terrain, and deck loads retry on the next request after a failure;
 * the sheds retry on their own timer (`SHED_FAILURE_RETRY_MS`).
 */
function startLoading(): {
  walk: Promise<WalkData>;
  buildings: Promise<BuildingData | null>;
  trees: Promise<TreeData | null>;
  sheds: Promise<ShedData | null>;
  terrain: Promise<TerrainData | null>;
  decks: Promise<DeckSource | null>;
} {
  return {
    walk: walkData(),
    // Without building data the route is still useful, by length only.
    buildings: buildingData().catch(() => null),
    // Without tree data, routes count building shade only.
    trees: treeData().catch(() => null),
    // `shedData` never rejects: without a usable copy (none built, offline, or too old) it gives null,
    // and sheds just don't count.
    sheds: shedData(),
    // Without terrain data, shadows are cast on flat ground.
    terrain: terrainData().catch(() => null),
    // Without decks, viaducts and bridges cast no shade.
    decks: deckData().catch(() => null),
  };
}

/**
 * The last walk's graph and shade, for planning it again with other settings,
 * dropped after {@link MEMO_IDLE_MS} without a request: a 5 km walk's takes 110 to 250 MB.
 */
const memo = emptyMemo();
const MEMO_IDLE_MS = 60 * 1000;
let memoTimer: ReturnType<typeof setTimeout> | undefined;

let latest: RouteRequest | null = null;
let running = false;
/** Set by a cancel message while a request runs, so it aborts at its next check and posts nothing. */
let cancelled = false;

// A flexible walk can yield over a hundred times. Nested zero-delay timers add 4 ms per yield.
// Only one search runs at a time, so there is at most one outstanding checkpoint.
const checkpoint = new MessageChannel();

/** Let queued messages arrive, then say whether a newer request superseded this one. */
async function superseded(): Promise<boolean> {
  await new Promise<void>((resolve) => {
    checkpoint.port1.onmessage = () => resolve();
    checkpoint.port2.postMessage(null);
  });
  return latest !== null || cancelled;
}

async function handle(request: RouteRequest): Promise<RouteResponse | null> {
  const { id } = request;
  const loading = startLoading();
  // Without them, or for a visitor who has been in none, closed areas stay closed.
  const loadingClosed = (request.opened ?? []).length > 0 ? closedData().catch(() => null) : null;
  let walk: WalkData;
  try {
    walk = await loading.walk;
  } catch (error) {
    return { type: "unavailable", id, reason: String(error) };
  }
  const [buildings, trees, sheds, terrain, decks, closed] = await Promise.all([
    loading.buildings,
    loading.trees,
    loading.sheds,
    loading.terrain,
    loading.decks,
    loadingClosed,
  ]);
  if (await superseded()) {
    return null;
  }
  const plan = await planRoute(walk, buildings, request, superseded, trees, sheds, null, terrain, memo, decks, closed);
  return plan === null ? null : { ...plan, id };
}

async function run(): Promise<void> {
  if (running) {
    return;
  }
  running = true;
  clearTimeout(memoTimer);
  try {
    while (latest !== null) {
      const request = latest;
      latest = null;
      let response: RouteResponse | null;
      try {
        response = await handle(request);
      } catch (error) {
        response = { type: "error", id: request.id, message: String(error) };
      }
      const wasCancelled = cancelled;
      cancelled = false;
      if (response !== null && !wasCancelled) {
        self.postMessage(response);
      }
    }
  } finally {
    running = false;
    memoTimer = setTimeout(() => {
      memo.walk = null;
    }, MEMO_IDLE_MS);
  }
}

self.addEventListener("message", (event: MessageEvent<unknown>) => {
  if (recordFirstView(event)) return;
  if (isRouteCancel(event.data)) {
    latest = null;
    cancelled = running;
    return;
  }
  if (isRouteRequest(event.data)) {
    latest = event.data;
    void run();
  }
});
