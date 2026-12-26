import type { Building } from "./buildings";
import { createProjection } from "./projection";
import { DEFAULT_MAX_SHADOW_LENGTH_M, isSunUp, shadowOffset } from "./shadow";
import type { StreetCover } from "./streetCover";
import type { SunPosition } from "./sun";
import type { DecodedTreeTile } from "./treeTiles";
import { decodeTile, gridToLat, gridToLng, latToTileY, lngToTileX, TILE_UNITS, TILE_ZOOM, type DecodedTile, type GridExtent } from "./tiles";

/**
 * The building tiles' `manifest.json` (see `pipeline/README.md`, "Manifest"),
 * which tiles exist, and which buildings can shade an area.
 */

/** A tile's address and its content bounds in tile-local grid units (building and tree manifests alike). */
export interface TileExtent extends GridExtent {
  x: number;
  y: number;
}

/** One tile of the manifest, with its content bounds in tile-local grid units. */
export interface ManifestTile extends TileExtent {
  buildings: number;
}

/**
 * The parts of the manifest the app uses.
 * Not `maxOverhangM`: each tile's own content bounds are close, so they're used instead.
 */
export interface Manifest {
  maxHeightM: number;
  tiles: ManifestTile[];
}

/** West, south, east, north, in degrees. */
export interface Bounds {
  west: number;
  south: number;
  east: number;
  north: number;
}

function numberField(record: object, key: string): number {
  const value: unknown = (record as Record<string, unknown>)[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`manifest: ${key} is not a number`);
  }
  return value;
}

/**
 * A manifest's tiles, from its columns of numbers (`pipeline/README.md`, "Served manifest"):
 * one object of `fields` per tile; throws if a column is missing, malformed, or of another length than the rest.
 */
export function manifestTiles<K extends string>(manifest: object, fields: readonly K[]): Array<Record<K, number>> {
  const columns: unknown = "tiles" in manifest ? manifest.tiles : undefined;
  if (typeof columns !== "object" || columns === null || Array.isArray(columns)) {
    throw new Error("manifest: tiles is not columns");
  }
  const tiles: Array<Record<K, number>> = [];
  fields.forEach((field, f) => {
    const column = (columns as Record<string, unknown>)[field];
    if (!Array.isArray(column) || (f > 0 && column.length !== tiles.length)) {
      throw new Error(`manifest: ${field} is not a column of a number per tile`);
    }
    column.forEach((value: unknown, i) => {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(`manifest: ${field} is not a number`);
      }
      const tile = tiles[i] ?? {} as Record<K, number>;
      tile[field] = value;
      tiles[i] = tile;
    });
  });
  return tiles;
}

/** Tile-local grid units per step of a manifest's content bounds. */
export const BOUNDS_UNITS = 256;

/** A tile's content bounds in the steps a manifest has them in, which are never inside the content. */
export function boundsSteps({ minX, minY, maxX, maxY }: GridExtent): GridExtent {
  const step = (units: number): number => Math.floor(units / BOUNDS_UNITS);
  // The upper ones are the step just past the content, so that content ending on a tile's last unit ends in that tile.
  return { minX: step(minX), minY: step(minY), maxX: step(maxX) + 1, maxY: step(maxY) + 1 };
}

/** {@link manifestTiles} with their content bounds, read from steps into tile-local grid units, both ends inclusive. */
export function manifestExtents<K extends string>(manifest: object, fields: readonly K[]): Array<Record<K, number> & TileExtent> {
  if (numberField(manifest, "boundsUnits") !== BOUNDS_UNITS) {
    throw new Error("manifest: unsupported bounds");
  }
  const columns: ReadonlyArray<K | keyof TileExtent> = ["x", "y", "minX", "minY", "maxX", "maxY", ...fields];
  return manifestTiles(manifest, columns).map((tile) => ({
    ...tile,
    minX: tile.minX * BOUNDS_UNITS,
    minY: tile.minY * BOUNDS_UNITS,
    maxX: tile.maxX * BOUNDS_UNITS - 1,
    maxY: tile.maxY * BOUNDS_UNITS - 1,
  }));
}

/** Validate a parsed `manifest.json`; throws on anything this app can't read. */
export function parseManifest(json: unknown): Manifest {
  if (typeof json !== "object" || json === null) {
    throw new Error("manifest: not an object");
  }
  const record = json as Record<string, unknown>;
  if (record["format"] !== "SLB2" || record["tileZoom"] !== TILE_ZOOM || record["coordZoom"] !== 31) {
    throw new Error("manifest: unsupported format");
  }
  return { maxHeightM: numberField(json, "maxHeightM"), tiles: manifestExtents(json, ["buildings"]) };
}

/**
 * A short version of the data build: the first 16 hex digits of the SHA-256 of the manifest's text.
 * Every build writes a new manifest (its `source.built` time changes at least),
 * so tile URLs tagged with it never mix tiles of two builds in a cache.
 */
export async function manifestVersion(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest).subarray(0, 8), (b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** A shadow's displacement in degrees, `[dLng, dLat]`, at a latitude. */
export function offsetDegrees(heightM: number, sun: SunPosition, maxShadowLengthM: number, lat: number):
    [number, number] {
  const [dx, dy] = shadowOffset(heightM, sun, maxShadowLengthM);
  const [lng, offsetLat] = createProjection(0, lat).unproject(dx, dy);
  return [lng, offsetLat - lat];
}

export function intersects(a: Bounds, b: Bounds): boolean {
  return a.west <= b.east && b.west <= a.east && a.south <= b.north && b.south <= a.north;
}

/** A box grown to also cover itself moved by `[dLng, dLat]`. */
export function sweep(box: Bounds, [dLng, dLat]: [number, number]): Bounds {
  return {
    west: box.west + Math.min(0, dLng),
    south: box.south + Math.min(0, dLat),
    east: box.east + Math.max(0, dLng),
    north: box.north + Math.max(0, dLat),
  };
}

/** What {@link tilesReaching} needs of a manifest. */
export interface ReachManifest<T extends TileExtent = TileExtent> {
  maxHeightM: number;
  tiles: readonly T[];
  /**
   * How far, in meters and in any direction, a shadow can reach past the content swept by `lengthM`
   * (the tallest one's shadow length); none by default.
   * Tree shadows' polygons need it (`treeReachManifest`).
   */
  slackM?: (lengthM: number) => number;
}

/**
 * The ground, for finding what can shade an area in 3D:
 * a building standing higher than the area's lowest ground casts a longer shadow onto it,
 * as if it were taller by the difference (see `castOnTerrain` in `src/shadowIndex.ts`).
 */
export interface ReachTerrain {
  /** The lowest ground of the area, in meters. */
  floorM: number;
  /** The highest ground of a tile (zoom 15), in meters, or `NaN` where unknown. */
  tileTopM(x: number, y: number): number;
  /** The base of each building of a decoded tile (`buildingBases` in `src/ground.ts`), `NaN` where unknown. */
  buildingBases(tile: DecodedTile): Float32Array;
  /** The ground at each tree's trunk of a decoded tile (`treeBases` in `src/ground.ts`), `NaN` where unknown. */
  treeBases(tile: DecodedTreeTile): Float32Array;
}

/** How much higher than `reach`'s floor something on `groundM` stands, or 0 without terrain or below the floor. */
export function dropM(groundM: number, reach: ReachTerrain | undefined): number {
  return reach === undefined || !(groundM > reach.floorM) ? 0 : groundM - reach.floorM;
}

/**
 * Tiles holding a building whose shadow can reach `area`:
 * those whose content bounds, swept by the tallest building's shadow (and grown by `slackM`), intersect it.
 * Shadows point away from the sun, so only tiles on the sun's side of the area count.
 * With `reach`, each tile's shadows are lengthened by its highest ground's drop to the area's lowest.
 */
export function tilesReaching<T extends TileExtent>(
  manifest: ReachManifest<T>,
  area: Bounds,
  sun: SunPosition,
  maxShadowLengthM: number = DEFAULT_MAX_SHADOW_LENGTH_M,
  reach?: ReachTerrain,
): T[] {
  if (!isSunUp(sun)) {
    return [];
  }
  // The offset is largest in degrees of longitude at the area's most poleward edge.
  const lat = Math.max(Math.abs(area.south), Math.abs(area.north));
  const offset = offsetDegrees(manifest.maxHeightM, sun, maxShadowLengthM, lat);
  const slackM = manifest.slackM?.(Math.hypot(...shadowOffset(manifest.maxHeightM, sun, maxShadowLengthM))) ?? 0;
  const [slackLng, slackLat] = createProjection(0, lat).unproject(slackM, slackM);
  const slackLatDeg = slackLat - lat;
  const tanAltitude = Math.tan((sun.altitudeDeg * Math.PI) / 180);
  const unitOffset = offsetDegrees(1, { ...sun, altitudeDeg: 45 }, Infinity, lat);
  const [lngPerM, oneLat] = createProjection(0, lat).unproject(1, 1);
  const latPerM = oneLat - lat;
  // Most of a city's tiles are farther than any shadow reaches: rule them out before working out their own reach.
  // A building is in the tile of one point of it, so content may poke into the next tile over.
  const farM = maxShadowLengthM + (manifest.slackM?.(maxShadowLengthM) ?? 0);
  const farMinX = lngToTileX(area.west - farM * lngPerM) - 1;
  const farMaxX = lngToTileX(area.east + farM * lngPerM) + 1;
  const farMinY = latToTileY(area.north + farM * latPerM) - 1;
  const farMaxY = latToTileY(area.south - farM * latPerM) + 1;
  return manifest.tiles.filter((tile) => {
    if (tile.x < farMinX || tile.x > farMaxX || tile.y < farMinY || tile.y > farMaxY) {
      return false;
    }
    const drop = reach === undefined ? 0 : dropM(reach.tileTopM(tile.x, tile.y), reach);
    let tileOffset = offset;
    let tileSlackLng = slackLng;
    let tileSlackLat = slackLatDeg;
    if (drop > 0) {
      // Degrees are linear in meters at a latitude, so scaled from one meter's.
      const lengthM = Math.min((manifest.maxHeightM + drop) / tanAltitude, maxShadowLengthM);
      tileOffset = [unitOffset[0] * lengthM, unitOffset[1] * lengthM];
      const tileSlackM = manifest.slackM?.(lengthM) ?? 0;
      tileSlackLng = lngPerM * tileSlackM;
      tileSlackLat = latPerM * tileSlackM;
    }
    const originX = tile.x * TILE_UNITS;
    const originY = tile.y * TILE_UNITS;
    const content: Bounds = {
      west: gridToLng(originX + tile.minX) - tileSlackLng,
      south: gridToLat(originY + tile.maxY) - tileSlackLat,
      east: gridToLng(originX + tile.maxX) + tileSlackLng,
      north: gridToLat(originY + tile.minY) + tileSlackLat,
    };
    return intersects(sweep(content, tileOffset), area);
  });
}

/**
 * Buildings of the tiles whose own shadow (footprint swept by its offset) intersects `area`,
 * with `reach`, lengthened by their base's drop to the area's lowest ground,
 * and with `cover`, only those whose shadow may reach one of its streets.
 */
export function buildingsReaching(
  tiles: readonly DecodedTile[],
  area: Bounds,
  sun: SunPosition,
  maxShadowLengthM: number = DEFAULT_MAX_SHADOW_LENGTH_M,
  reach?: ReachTerrain,
  cover?: StreetCover,
): Building[] {
  const result: Building[] = [];
  if (!isSunUp(sun)) {
    return result;
  }
  const lat = (area.south + area.north) / 2;
  // Offsets scale with height until the cap, so compute one for 1 m and scale it.
  const tanAltitude = Math.tan((sun.altitudeDeg * Math.PI) / 180);
  const [unitLng, unitLat] = offsetDegrees(1, { ...sun, altitudeDeg: 45 }, Infinity, lat);
  for (const tile of tiles) {
    const { bounds, heights } = tile;
    const bases = reach?.buildingBases(tile);
    for (let i = 0; i < heights.length; i++) {
      const heightM = bases === undefined ? heights[i] ?? 0 : (heights[i] ?? 0) + dropM(bases[i] ?? NaN, reach);
      const length = Math.min(heightM / tanAltitude, maxShadowLengthM);
      const box: Bounds = {
        west: bounds[4 * i] ?? 0,
        south: bounds[4 * i + 1] ?? 0,
        east: bounds[4 * i + 2] ?? 0,
        north: bounds[4 * i + 3] ?? 0,
      };
      if (intersects(sweep(box, [unitLng * length, unitLat * length]), area)
          && (cover === undefined || cover.reaches(box.west, box.south, box.east, box.north, length))) {
        result.push(tile.building(i));
      }
    }
  }
  return result;
}

/** Fetches one tile's bytes, or rejects. */
export type TileFetcher = (x: number, y: number) => Promise<Uint8Array>;

/** What reading decoded tiles needs: a {@link TileCache}, or a {@link heldTiles} over one. */
export interface TileGetter<T> {
  get(x: number, y: number): Promise<T>;
  /** Mark a tile as just used without reading it, if this keeps a recency order. */
  touch?(x: number, y: number): void;
}

/**
 * Tiles from `source`, each kept once read, for one task that reads the same tiles again and again.
 * A route's shadow slices each read all the tiles reaching its area, often more than the cache holds,
 * so through the cache alone each slice would fetch and decode them all again.
 * Failed reads are not kept, so the next read tries again, as with the cache.
 * Each read of a kept tile still touches it in `source`,
 * so the tiles a task keeps using stay the most recently used there, as they would without this.
 * Drop it when the task ends, to free the tiles the cache no longer holds.
 */
export function heldTiles<T>(source: TileGetter<T>): TileGetter<T> {
  const held = new Map<string, Promise<T>>();
  return {
    get(x, y) {
      const key = `${x}/${y}`;
      const kept = held.get(key);
      if (kept !== undefined) {
        source.touch?.(x, y);
        return kept;
      }
      const loading = source.get(x, y);
      loading.catch(() => {
        if (held.get(key) === loading) {
          held.delete(key);
        }
      });
      held.set(key, loading);
      return loading;
    },
  };
}

/**
 * A bounded least-recently-used cache of decoded tiles,
 * sharing one fetch between concurrent requests for the same tile.
 * Failed fetches are not cached, so they're retried on the next request.
 */
export class TileCache<T> {
  private readonly entries = new Map<string, Promise<T>>();

  constructor(
    private readonly fetchTile: TileFetcher,
    readonly capacity: number,
    private readonly decode: (data: Uint8Array, x: number, y: number) => T,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  get(x: number, y: number): Promise<T> {
    const key = `${x}/${y}`;
    const cached = this.entries.get(key);
    if (cached !== undefined) {
      this.markUsed(key, cached);
      return cached;
    }
    const loading = this.fetchTile(x, y).then((data) => this.decode(data, x, y));
    loading.catch(() => {
      if (this.entries.get(key) === loading) {
        this.entries.delete(key);
      }
    });
    this.entries.set(key, loading);
    while (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) {
        break;
      }
      this.entries.delete(oldest.value);
    }
    return loading;
  }

  /** Mark a tile as most recently used, if it's held; a tile already evicted stays out. */
  touch(x: number, y: number): void {
    const key = `${x}/${y}`;
    const cached = this.entries.get(key);
    if (cached !== undefined) {
      this.markUsed(key, cached);
    }
  }

  private markUsed(key: string, entry: Promise<T>): void {
    // Re-insert to make it the newest in the map's insertion order.
    this.entries.delete(key);
    this.entries.set(key, entry);
  }
}

/**
 * Decoded tiles kept in memory for the map's shadows.
 * A dense building tile decodes to about 370 KB of typed arrays and a dense tree tile to about 140 KB,
 * and a phone-sized view with its shadow margin needs up to about 12 tiles (Midtown at zoom 15),
 * so this keeps two views' worth.
 */
export const TILE_CACHE_CAPACITY = 24;

/**
 * Decoded tiles of each kind kept in memory for routes.
 * A 5 km route's shade reaches about 48 building tiles and 42 tree tiles,
 * so this keeps all of one, with room to spare, for the next route nearby:
 * at most about 24 MB of building tiles and 9 MB of tree tiles.
 */
export const ROUTE_TILE_CACHE_CAPACITY = 64;

/** The building data of one release: its manifest, version, and tile cache. */
export interface BuildingData {
  manifest: Manifest;
  /** {@link manifestVersion} of the manifest, appended to tile URLs as `?v=`. */
  version: string;
  tiles: TileCache<DecodedTile>;
}

/** Minimal `fetch`, so tests can pass a fake. */
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * Thrown for a tile that disagrees with its manifest entry, so it isn't used:
 * it belongs to another data release (see {@link checkedDecoder}).
 */
export class TileMismatchError extends Error {
  override name = "TileMismatchError";
}

/** What every manifest lists per tile. */
export interface ManifestEntry {
  x: number;
  y: number;
}

/**
 * Wrap a tile decoder to check each tile against its manifest entry:
 * its own `x` and `y`, and `matches` (e.g. its tree count).
 * A tile that disagrees, or can't be decoded (cut off, or of another release's format),
 * throws {@link TileMismatchError} after calling `onMismatch`.
 *
 * This catches tiles of a newer release fetched under an older manifest's `?v=`:
 * GitHub Pages ignores the query and serves whatever is deployed.
 * The service worker still keeps those bytes under the old URL
 * (its `CacheFirst` stores them in the background, so a worker can't reliably delete them),
 * but every later read of them is rejected the same way, and they age out.
 */
export function checkedDecoder<T extends { x: number; y: number }, E extends ManifestEntry>(
  entries: readonly E[],
  decode: (data: Uint8Array) => T,
  matches: (tile: T, entry: E) => boolean,
  onMismatch: () => void = () => undefined,
): (data: Uint8Array, x: number, y: number) => T {
  const byKey = new Map(entries.map((entry) => [`${entry.x}/${entry.y}`, entry]));
  const mismatch = (x: number, y: number, what: string, cause?: unknown): TileMismatchError => {
    onMismatch();
    return new TileMismatchError(`tile ${x}/${y}: ${what} differs from the manifest`, { cause });
  };
  return (data, x, y) => {
    const entry = byKey.get(`${x}/${y}`);
    if (entry === undefined) {
      throw mismatch(x, y, "presence");
    }
    let tile: T;
    try {
      tile = decode(data);
    } catch (error) {
      throw mismatch(x, y, "format", error);
    }
    if (tile.x !== x || tile.y !== y) {
      throw mismatch(x, y, "address");
    }
    if (!matches(tile, entry)) {
      throw mismatch(x, y, "content");
    }
    return tile;
  };
}

/** Whether a building tile has the count of buildings and the content bounds its manifest entry says. */
function buildingTileMatches(tile: DecodedTile, entry: ManifestTile): boolean {
  const own = boundsSteps(tile.extent);
  const listed = boundsSteps(entry);
  return tile.buildingCount === entry.buildings
    && own.minX === listed.minX && own.minY === listed.minY && own.maxX === listed.maxX && own.maxY === listed.maxY;
}

/**
 * Load the manifest under `dataUrl` (e.g. `/sunlight/data/buildings/`)
 * and set up fetching its tiles as `<dataUrl>15/<x>/<y>.bin?v=<version>`.
 * Rejects when the manifest is missing or unreadable (e.g. no data release yet).
 */
export async function loadBuildingData(
  dataUrl: string,
  fetchFn: Fetch = (url, init) => fetch(url, init),
  capacity: number = TILE_CACHE_CAPACITY,
  onMismatch?: () => void,
): Promise<BuildingData> {
  const { text, version } = await fetchManifest(dataUrl, fetchFn);
  const manifest = parseManifest(JSON.parse(text));
  const decode = checkedDecoder(manifest.tiles, decodeTile, buildingTileMatches, onMismatch);
  const tiles = new TileCache(versionedTileFetcher(dataUrl, version, fetchFn), capacity, decode);
  return { manifest, version, tiles };
}

/**
 * Fetch `<dataUrl>manifest.json`'s text (or that of another file, `name`) and its {@link manifestVersion}; rejects when it's missing.
 * `no-cache` revalidates the browser's HTTP cache (GitHub Pages allows 10 minutes),
 * so a recheck soon after a release sees it.
 */
export async function fetchManifest(dataUrl: string, fetchFn: Fetch, name = "manifest.json"): Promise<{ text: string; version: string }> {
  const response = await fetchFn(`${dataUrl}${name}`, { cache: "no-cache" });
  if (!response.ok) {
    throw new Error(`${name}: HTTP ${response.status}`);
  }
  const text = await response.text();
  return { text, version: await manifestVersion(text) };
}

/** Fetches tiles as `<dataUrl>15/<x>/<y>.bin?v=<version>`. */
export function versionedTileFetcher(dataUrl: string, version: string, fetchFn: Fetch): TileFetcher {
  return async (x, y) => {
    const tileResponse = await fetchFn(`${dataUrl}${TILE_ZOOM}/${x}/${y}.bin?v=${version}`);
    if (!tileResponse.ok) {
      throw new Error(`tile ${x}/${y}: HTTP ${tileResponse.status}`);
    }
    return new Uint8Array(await tileResponse.arrayBuffer());
  };
}

/** What {@link buildingsForArea} needs: a manifest and its tiles (a {@link BuildingData}, or held tiles over one). */
export interface BuildingSource {
  manifest: Manifest;
  tiles: TileGetter<DecodedTile>;
}

/** Buildings that can shade an area, and how many of the tiles needed couldn't be loaded. */
export interface AreaBuildings {
  buildings: Building[];
  tiles: number;
  failedTiles: number;
}

/** Fetch (or reuse) every tile reaching `area` and pick the buildings whose shadows reach it (in 3D with `reach`). */
export async function buildingsForArea(
  data: BuildingSource,
  area: Bounds,
  sun: SunPosition,
  maxShadowLengthM: number = DEFAULT_MAX_SHADOW_LENGTH_M,
  reach?: ReachTerrain,
  cover?: StreetCover,
): Promise<AreaBuildings> {
  const entries = tilesReaching(data.manifest, area, sun, maxShadowLengthM, reach);
  const results = await Promise.allSettled(entries.map((entry) => data.tiles.get(entry.x, entry.y)));
  const tiles: DecodedTile[] = [];
  for (const result of results) {
    if (result.status === "fulfilled") {
      tiles.push(result.value);
    }
  }
  return {
    buildings: buildingsReaching(tiles, area, sun, maxShadowLengthM, reach, cover),
    tiles: entries.length,
    failedTiles: entries.length - tiles.length,
  };
}

/** How long a worker uses a loaded manifest before checking for a new data release. */
export const DATA_RECHECK_MS = 60 * 60 * 1000;

/** After a tile disagreed with its manifest, how soon the manifest may be checked again. */
export const DATA_MISMATCH_RECHECK_MS = 60 * 1000;

/** After a failed recheck, how long the held copy is used before trying again. */
export const DATA_FAILURE_RETRY_MS = 5 * 60 * 1000;

/** Options for {@link releaseSource}. */
export interface ReleaseSourceOptions {
  /** Without a copy, how long after a failed load to wait before trying again (by default, not at all). */
  failureRetryMs?: number;
  /** The clock, in ms. */
  now?: () => number;
}

/**
 * A getter for one data release (buildings, trees, or walking) in a long-lived worker.
 * A deploy that changes only the data release doesn't change the service worker,
 * so an open app never reloads; this keeps a worker from holding the old release forever.
 *
 * The first call loads it, and a failure rejects (and is retried after `failureRetryMs`).
 * Once the held copy is {@link DATA_RECHECK_MS} old, the next call reloads the manifest and waits for it:
 * going on with the old copy would fetch uncached tiles under the old `?v=`,
 * which Pages answers with the new release's bytes.
 * A tile that disagreed with the held copy's manifest (`load`'s `onMismatch`) makes the next call reload too,
 * at most once per {@link DATA_MISMATCH_RECHECK_MS}.
 * A reload with the same version keeps the held copy and its decoded tiles;
 * a new version replaces it, with a fresh {@link TileCache}.
 * Requests already holding the old copy finish with it, so no request mixes two releases.
 * A failed reload keeps the held copy and tries again after {@link DATA_FAILURE_RETRY_MS}.
 * The app coming to the foreground needs no message of its own: it sends a request, which runs this check.
 */
export function releaseSource<T extends { version: string }>(
  load: (onMismatch: () => void) => Promise<T>,
  { failureRetryMs = 0, now = (): number => performance.now() }: ReleaseSourceOptions = {},
): () => Promise<T> {
  let current: T | null = null;
  /** When `current` was last loaded or confirmed. */
  let checkedMs = 0;
  /** When a tile of `current` disagreed with its manifest, or null. */
  let mismatchMs: number | null = null;
  /** When the last load failed, and why, or null. */
  let failed: { ms: number; error: unknown } | null = null;
  let inFlight: Promise<void> | null = null;

  const reload = async (): Promise<void> => {
    const startedMs = now();
    const loaded: { data: T | null } = { data: null };
    const onMismatch = (): void => {
      // A tile of a copy that's been replaced, or never used, says nothing about the current one.
      if (loaded.data !== null && loaded.data === current) {
        mismatchMs ??= now();
      }
    };
    try {
      const data = await load(onMismatch);
      loaded.data = data;
      if (current === null || data.version !== current.version) {
        current = data;
      }
      checkedMs = startedMs;
      mismatchMs = null;
      failed = null;
    } catch (error) {
      failed = { ms: startedMs, error };
    }
  };

  return async () => {
    const nowMs = now();
    const retryMs = current === null ? failureRetryMs : DATA_FAILURE_RETRY_MS;
    const waiting = failed !== null && nowMs - failed.ms < retryMs;
    const due = current === null
      || nowMs - checkedMs >= DATA_RECHECK_MS
      || (mismatchMs !== null && nowMs - checkedMs >= DATA_MISMATCH_RECHECK_MS);
    if (inFlight !== null || (due && !waiting)) {
      inFlight ??= reload().finally(() => {
        inFlight = null;
      });
      await inFlight;
    }
    if (current === null) {
      throw failed === null ? new Error("data not loaded") : failed.error;
    }
    return current;
  };
}
