import { mergedLandedShadow } from "./landedShadow";
import { loadPlanTerrain } from "./routePlanner";
import { mergedShadow } from "./shadow";
import {
  isShadowRequest,
  MAX_BUILDINGS,
  MAX_DRAWN_SHADOW_M,
  MAX_TREES,
  type ShadowRequest,
  type ShadowResponse,
} from "./shadowProtocol";
import { loadTerrainData, type TerrainData, type TerrainField } from "./terrainTiles";
import { buildingsForArea, loadBuildingData, releaseSource, type BuildingData } from "./tileSource";
import { mergedTreeShadows, type TreeShade } from "./treeShadow";
import { loadTreeData, treesForArea, type TreeData } from "./treeTiles";

/**
 * Web Worker that fetches and decodes building tiles and unions their shadows,
 * which takes hundreds of milliseconds to seconds and would freeze the map on the main thread.
 * Only the latest request matters: older ones still waiting are dropped,
 * and one superseded while its tiles load is dropped before its union.
 */

/**
 * Where CI puts the data release's tiles: `public/data/buildings/` in the build.
 * For local development, `public/data/buildings` can be a symlink to the pipeline's output
 * (see `.gitignore`).
 */
const DATA_URL = `${import.meta.env.BASE_URL}data/buildings/`;
/** The street trees, served the same way as `data/trees/`. */
const TREES_URL = `${import.meta.env.BASE_URL}data/trees/`;
/** The ground's heights, served the same way as `data/terrain/`. */
const TERRAIN_URL = `${import.meta.env.BASE_URL}data/terrain/`;

let latest: ShadowRequest | null = null;
let running = false;

/** The building data, rechecked for a new release (see `releaseSource`); a failure is retried on the next request. */
const buildingData = releaseSource((onMismatch) => loadBuildingData(DATA_URL, undefined, undefined, onMismatch));

/** How long a failed tree or terrain data load is remembered before the next request retries it. */
const FAILURE_RETRY_MS = 5 * 60 * 1000;

/** The tree data, rechecked like the buildings; a failure is remembered for {@link FAILURE_RETRY_MS}, then retried. */
const treeData = releaseSource(
  (onMismatch) => loadTreeData(TREES_URL, undefined, undefined, onMismatch).catch((error: unknown) => {
    console.warn("tree data failed to load; retrying in 5 minutes", error);
    throw error;
  }),
  { failureRetryMs: FAILURE_RETRY_MS },
);

/** The terrain data, rechecked and retried like the trees. */
const terrainData = releaseSource(
  (onMismatch) => loadTerrainData(TERRAIN_URL, undefined, undefined, onMismatch).catch((error: unknown) => {
    console.warn("terrain data failed to load; retrying in 5 minutes", error);
    throw error;
  }),
  { failureRetryMs: FAILURE_RETRY_MS },
);

/** The last update's terrain, used again while it holds every tile needed: what's worked out per field is then kept. */
let lastField: TerrainField | null = null;

/** Let queued messages arrive, so a newer request can supersede this one. */
function yieldToMessages(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function handle(request: ShadowRequest): Promise<ShadowResponse | null> {
  const { id, area, sun, dateMs } = request;
  let loaded: BuildingData;
  try {
    loaded = await buildingData();
  } catch (error) {
    return { type: "unavailable", id, reason: String(error) };
  }
  // Without tree data the building shadows are still drawn, and without terrain data they're drawn as on flat ground.
  const [treeSource, terrain]: [TreeData | null, TerrainData | null] = await Promise.all([
    treeData().catch(() => null),
    terrainData().catch(() => null),
  ]);
  const ground = terrain === null ? null : await loadPlanTerrain(terrain, loaded, treeSource, area, [sun], null, lastField);
  const field = ground?.field ?? null;
  lastField = field ?? lastField;
  const found = await buildingsForArea(loaded, area, sun, MAX_DRAWN_SHADOW_M, ground?.reach);
  const foundTrees = treeSource === null
    ? { trees: [], failedTiles: 0 }
    : await treesForArea(treeSource, area, sun, MAX_DRAWN_SHADOW_M, ground?.reach);
  await yieldToMessages();
  if (latest !== null) {
    return null;
  }
  if (found.buildings.length > MAX_BUILDINGS) {
    return { type: "tooMany", id, buildings: found.buildings.length };
  }
  const start = performance.now();
  const options = { maxShadowLengthM: MAX_DRAWN_SHADOW_M, clip: area };
  const merged = field === null
    ? mergedShadow(found.buildings, sun, options)
    : mergedLandedShadow(found.buildings, sun, field, area, options);
  // Above `MAX_TREES` the largest crowns are drawn: they shade the most ground.
  // A full sort takes about 22 ms for 89,000 trees in a 4 km wide view of Park Slope.
  const drawnTrees = foundTrees.trees.length > MAX_TREES
    ? [...foundTrees.trees].sort((a, b) => b.radiusM - a.radiusM).slice(0, MAX_TREES)
    : foundTrees.trees;
  const treeShade: TreeShade[] = mergedTreeShadows(drawnTrees, sun, new Date(dateMs), options, field);
  return {
    type: "shadow",
    id,
    polygons: merged.allShade ? [] : merged.polygons,
    trees: treeShade,
    buildings: found.buildings.length,
    treeCount: drawnTrees.length,
    // There's terrain under every building, so none at all means that all of it failed to load.
    failedTiles: found.failedTiles + foundTrees.failedTiles
      + (ground?.failedTiles ?? (terrain !== null && found.buildings.length > 0 ? 1 : 0)),
    ms: performance.now() - start,
  };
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
      let response: ShadowResponse | null;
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
  if (isShadowRequest(event.data)) {
    latest = event.data;
    void run();
  }
});
