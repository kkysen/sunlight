import { decksForArea, loadDeckSource, type DeckSource } from "./decks";
import { dataFetch, recordFirstView } from "./firstView";
import { loadPlanTerrain } from "./routePlanner";
import {
  isShadowCancel,
  isShadowRequest,
  MAX_DRAWN_SHADOW_M,
  type ShadowRequest,
  type ShadowResponse,
} from "./shadowProtocol";
import { shadowMesh } from "./shadowMesh";
import { loadTerrainData, type TerrainData, type TerrainField } from "./terrainTiles";
import { buildingsForArea, loadBuildingData, releaseSource, type BuildingData } from "./tileSource";
import { loadTreeData, treesForArea, type TreeData } from "./treeTiles";

/**
 * Web Worker that fetches and decodes building, tree, and terrain tiles and works out where their shadows land,
 * which can take hundreds of milliseconds and would freeze the map on the main thread.
 * A new view can start while the last one's tiles are still loading.
 * The tile caches share pending reads, and only the latest request continues after each load.
 */

/**
 * Where CI puts the data release's tiles: `public/data/buildings/` in the build.
 * For local development, `public/data/buildings` can be a symlink to `pipeline/merge_cities.py`'s output
 * (see `.gitignore`).
 */
const DATA_URL = `${import.meta.env.BASE_URL}data/buildings/`;
/** The trees, served the same way as `data/trees/`. */
const TREES_URL = `${import.meta.env.BASE_URL}data/trees/`;
/** The ground's heights, served the same way as `data/terrain/`. */
const TERRAIN_URL = `${import.meta.env.BASE_URL}data/terrain/`;
/** The decks of viaducts and bridges, served the same way as `data/decks/`. */
const DECKS_URL = `${import.meta.env.BASE_URL}data/decks/`;

/**
 * Tree shadows' darkness beside a building's, per unit of sun blocked:
 * lighter, about 0.63 under a crown in full leaf (which blocks 95%) and 0.33 under bare branches (50%).
 */
const TREE_SHADE = 2 / 3;

/** Decoded tiles of each kind kept in memory: a widest view's worth, so its update each minute doesn't read them again. */
const TILES_KEPT = 200;

let latest: ShadowRequest | null = null;

/** The building data, rechecked for a new release (see `releaseSource`); a failure is retried on the next request. */
const buildingData = releaseSource((onMismatch) => loadBuildingData(DATA_URL, dataFetch, TILES_KEPT, onMismatch));

/** How long a failed tree or terrain data load is remembered before the next request retries it. */
const FAILURE_RETRY_MS = 5 * 60 * 1000;

/** The tree data, rechecked like the buildings; a failure is remembered for {@link FAILURE_RETRY_MS}, then retried. */
const treeData = releaseSource(
  (onMismatch) => loadTreeData(TREES_URL, dataFetch, TILES_KEPT, onMismatch).catch((error: unknown) => {
    console.warn("tree data failed to load; retrying in 5 minutes", error);
    throw error;
  }),
  { failureRetryMs: FAILURE_RETRY_MS },
);

/** The terrain data, rechecked and retried like the trees. */
const terrainData = releaseSource(
  (onMismatch) => loadTerrainData(TERRAIN_URL, dataFetch, undefined, onMismatch).catch((error: unknown) => {
    console.warn("terrain data failed to load; retrying in 5 minutes", error);
    throw error;
  }),
  { failureRetryMs: FAILURE_RETRY_MS },
);

/** The decks, rechecked and retried like the trees. */
const deckData = releaseSource(
  (onMismatch) => loadDeckSource(DECKS_URL, dataFetch, onMismatch).catch((error: unknown) => {
    console.warn("deck data failed to load; retrying in 5 minutes", error);
    throw error;
  }),
  { failureRetryMs: FAILURE_RETRY_MS },
);

/** Reuse earlier terrain only within its release, even if a tile from a newer one fails to load. */
let lastGround: { version: string; field: TerrainField } | null = null;

/** Let queued messages arrive, so a newer request can supersede this one. */
function yieldToMessages(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function handle(request: ShadowRequest): Promise<ShadowResponse | null> {
  const { id, area, sun, dateMs, detail } = request;
  let loaded: BuildingData;
  let treeSource: TreeData | null;
  let terrain: TerrainData | null;
  let deckSource: DeckSource | null;
  try {
    // Only the buildings are required. Start all the independent reads together.
    [loaded, treeSource, terrain, deckSource] = await Promise.all([
      buildingData(),
      detail.trees ? treeData().catch(() => null) : null,
      detail.terrain ? terrainData().catch(() => null) : null,
      deckData().catch(() => null),
    ]);
  } catch (error) {
    return { type: "unavailable", id, reason: String(error) };
  }
  if (latest !== request) {
    return null;
  }
  // Started before the terrain is waited for. It never rejects.
  const decksNear = deckSource?.near(area, MAX_DRAWN_SHADOW_M);
  const previous = terrain !== null && lastGround?.version === terrain.version ? lastGround.field : null;
  const ground = terrain === null ? null : await loadPlanTerrain(terrain, loaded, treeSource, area, [sun], null, previous);
  if (latest !== request) {
    return null;
  }
  const field = ground?.field ?? null;
  if (field !== null && terrain !== null) {
    lastGround = { version: terrain.version, field };
  }
  const [found, foundTrees, foundDecks] = await Promise.all([
    buildingsForArea(loaded, area, sun, MAX_DRAWN_SHADOW_M, ground?.reach),
    treeSource === null
      ? { trees: [], failedTiles: 0 }
      : treesForArea(treeSource, area, sun, MAX_DRAWN_SHADOW_M, ground?.reach),
    decksNear,
  ]);
  await yieldToMessages();
  if (latest !== request) {
    return null;
  }
  const start = performance.now();
  const mesh = shadowMesh({
    buildings: found.buildings,
    trees: foundTrees.trees,
    decks: foundDecks === undefined ? [] : decksForArea(foundDecks.data, area, sun, MAX_DRAWN_SHADOW_M),
    sun,
    date: new Date(dateMs),
    field,
    area,
    maxShadowLengthM: MAX_DRAWN_SHADOW_M,
  }, TREE_SHADE);
  return {
    type: "shadow",
    id,
    mesh,
    buildings: found.buildings.length,
    treeCount: foundTrees.trees.length,
    // There's terrain under every building, so none at all means that all of it failed to load.
    failedTiles: found.failedTiles + foundTrees.failedTiles + (foundDecks?.failedTiles ?? 0)
      + (ground?.failedTiles ?? (terrain !== null && found.buildings.length > 0 ? 1 : 0)),
    ms: performance.now() - start,
  };
}

async function run(request: ShadowRequest): Promise<void> {
  latest = request;
  let response: ShadowResponse | null;
  try {
    response = await handle(request);
  } catch (error) {
    response = { type: "error", id: request.id, message: String(error) };
  }
  if (latest === request && response !== null) {
    latest = null;
    self.postMessage(
      response,
      response.type === "shadow" ? { transfer: [response.mesh.positions.buffer, response.mesh.indices.buffer] } : {},
    );
  }
}

self.addEventListener("message", (event: MessageEvent<unknown>) => {
  if (recordFirstView(event)) return;
  if (isShadowCancel(event.data)) {
    latest = null;
  } else if (isShadowRequest(event.data)) {
    void run(event.data);
  }
});
