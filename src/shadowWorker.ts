import { mergedShadow } from "./shadow";
import {
  isShadowRequest,
  MAX_BUILDINGS,
  MAX_DRAWN_SHADOW_M,
  MAX_TREES,
  type ShadowRequest,
  type ShadowResponse,
} from "./shadowProtocol";
import { buildingsForArea, loadBuildingData, type BuildingData } from "./tileSource";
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

let data: Promise<BuildingData> | null = null;
let trees: Promise<TreeData> | null = null;
/** When the tree data last failed to load, in `performance.now()` ms, or null. */
let treesFailedAt: number | null = null;
let latest: ShadowRequest | null = null;
let running = false;

/** The building data, loaded once; a failure is retried on the next request. */
function buildingData(): Promise<BuildingData> {
  if (data === null) {
    const loading = loadBuildingData(DATA_URL);
    loading.catch(() => {
      if (data === loading) {
        data = null;
      }
    });
    data = loading;
  }
  return data;
}

/** How long a failed tree data load is remembered before the next request retries it. */
const TREE_FAILURE_RETRY_MS = 5 * 60 * 1000;

/** The tree data, loaded once; a failure is remembered for {@link TREE_FAILURE_RETRY_MS}, then retried. */
function treeData(): Promise<TreeData> {
  if (trees !== null && treesFailedAt !== null && performance.now() - treesFailedAt >= TREE_FAILURE_RETRY_MS) {
    trees = null;
    treesFailedAt = null;
  }
  if (trees === null) {
    const loading = loadTreeData(TREES_URL);
    loading.catch((error: unknown) => {
      if (trees === loading) {
        console.warn("tree data failed to load; retrying in 5 minutes", error);
        treesFailedAt = performance.now();
      }
    });
    trees = loading;
  }
  return trees;
}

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
  const found = await buildingsForArea(loaded, area, sun, MAX_DRAWN_SHADOW_M);
  // Without tree data the building shadows are still drawn.
  const treeSource: TreeData | null = await treeData().catch(() => null);
  const foundTrees = treeSource === null
    ? { trees: [], failedTiles: 0 }
    : await treesForArea(treeSource, area, sun, MAX_DRAWN_SHADOW_M);
  await yieldToMessages();
  if (latest !== null) {
    return null;
  }
  if (found.buildings.length > MAX_BUILDINGS) {
    return { type: "tooMany", id, buildings: found.buildings.length };
  }
  const start = performance.now();
  const merged = mergedShadow(found.buildings, sun, { maxShadowLengthM: MAX_DRAWN_SHADOW_M });
  // Above `MAX_TREES` the largest crowns are drawn: they shade the most ground.
  // A full sort takes about 22 ms for 89,000 trees in a 4 km wide view of Park Slope.
  const drawnTrees = foundTrees.trees.length > MAX_TREES
    ? [...foundTrees.trees].sort((a, b) => b.radiusM - a.radiusM).slice(0, MAX_TREES)
    : foundTrees.trees;
  const treeShade: TreeShade[] = mergedTreeShadows(drawnTrees, sun, new Date(dateMs), {
    maxShadowLengthM: MAX_DRAWN_SHADOW_M,
  });
  return {
    type: "shadow",
    id,
    polygons: merged.allShade ? [] : merged.polygons,
    trees: treeShade,
    buildings: found.buildings.length,
    treeCount: drawnTrees.length,
    failedTiles: found.failedTiles + foundTrees.failedTiles,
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
