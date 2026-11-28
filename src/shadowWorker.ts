import { mergedShadow } from "./shadow";
import {
  isShadowRequest,
  MAX_BUILDINGS,
  MAX_DRAWN_SHADOW_M,
  type ShadowRequest,
  type ShadowResponse,
} from "./shadowProtocol";
import { buildingsForArea, loadBuildingData, type BuildingData } from "./tileSource";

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

let data: Promise<BuildingData> | null = null;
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

/** Let queued messages arrive, so a newer request can supersede this one. */
function yieldToMessages(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function handle(request: ShadowRequest): Promise<ShadowResponse | null> {
  const { id, area, sun } = request;
  let loaded: BuildingData;
  try {
    loaded = await buildingData();
  } catch (error) {
    return { type: "unavailable", id, reason: String(error) };
  }
  const found = await buildingsForArea(loaded, area, sun, MAX_DRAWN_SHADOW_M);
  await yieldToMessages();
  if (latest !== null) {
    return null;
  }
  if (found.buildings.length > MAX_BUILDINGS) {
    return { type: "tooMany", id, buildings: found.buildings.length };
  }
  const start = performance.now();
  const merged = mergedShadow(found.buildings, sun, { maxShadowLengthM: MAX_DRAWN_SHADOW_M });
  return {
    type: "shadow",
    id,
    polygons: merged.allShade ? [] : merged.polygons,
    buildings: found.buildings.length,
    failedTiles: found.failedTiles,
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
