import { planRoute } from "./routePlanner";
import { isRouteRequest, type RouteRequest, type RouteResponse } from "./routeProtocol";
import { loadShedData, shedDataSource, type ShedData } from "./sheds";
import { loadBuildingData, type BuildingData } from "./tileSource";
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

/** Load once, retrying after a failure on the next request. */
function once<T>(load: () => Promise<T>): () => Promise<T> {
  let loading: Promise<T> | null = null;
  return () => {
    if (loading === null) {
      const current = load();
      current.catch(() => {
        if (loading === current) {
          loading = null;
        }
      });
      loading = current;
    }
    return loading;
  };
}

const walkData = once(() => loadWalkData(WALK_URL));
const buildingData = once(() => loadBuildingData(BUILDINGS_URL));
const treeData = once(() => loadTreeData(TREES_URL));
const shedData = shedDataSource((nowMs) => loadShedData(SHEDS_URL, undefined, nowMs));

let latest: RouteRequest | null = null;
let running = false;

/** Let queued messages arrive, then say whether a newer request superseded this one. */
async function superseded(): Promise<boolean> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  return latest !== null;
}

async function handle(request: RouteRequest): Promise<RouteResponse | null> {
  const { id } = request;
  let walk: WalkData;
  try {
    walk = await walkData();
  } catch (error) {
    return { type: "unavailable", id, reason: String(error) };
  }
  // Without building data the route is still useful, by length only.
  const buildings: BuildingData | null = await buildingData().catch(() => null);
  // Without tree data, routes count building shade only.
  const trees: TreeData | null = await treeData().catch(() => null);
  // `shedData` never rejects: without a usable copy (none built, offline, or too old) it gives null,
  // and sheds just don't count.
  const sheds: ShedData | null = await shedData();
  const plan = await planRoute(walk, buildings, request, superseded, trees, sheds);
  return plan === null ? null : { ...plan, id };
}

async function run(): Promise<void> {
  if (running) {
    return;
  }
  running = true;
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
      if (response !== null) {
        self.postMessage(response);
      }
    }
  } finally {
    running = false;
  }
}

self.addEventListener("message", (event: MessageEvent<unknown>) => {
  if (isRouteRequest(event.data)) {
    latest = event.data;
    void run();
  }
});
