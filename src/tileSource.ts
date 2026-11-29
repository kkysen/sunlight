import type { Building } from "./buildings";
import { createProjection } from "./projection";
import { DEFAULT_MAX_SHADOW_LENGTH_M, isSunUp, shadowOffset } from "./shadow";
import type { SunPosition } from "./sun";
import { decodeTile, gridToLat, gridToLng, TILE_UNITS, TILE_ZOOM, type DecodedTile } from "./tiles";

/**
 * The building tiles' `manifest.json` (see `pipeline/README.md`, "Manifest"),
 * which tiles exist, and which buildings can shade an area.
 */

/** A tile's address and its content bounds in tile-local grid units (building and tree manifests alike). */
export interface TileExtent {
  x: number;
  y: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** One tile of the manifest, with its content bounds in tile-local grid units. */
export interface ManifestTile extends TileExtent {
  buildings: number;
  bytes: number;
}

/**
 * The parts of the manifest the app uses.
 * Not `maxOverhangM`: each tile's own content bounds are exact, so they're used instead.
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

/** Validate a parsed `manifest.json`; throws on anything this app can't read. */
export function parseManifest(json: unknown): Manifest {
  if (typeof json !== "object" || json === null) {
    throw new Error("manifest: not an object");
  }
  const record = json as Record<string, unknown>;
  if (record["format"] !== "SLB1" || record["tileZoom"] !== TILE_ZOOM || record["coordZoom"] !== 31) {
    throw new Error("manifest: unsupported format");
  }
  const tiles = record["tiles"];
  if (!Array.isArray(tiles)) {
    throw new Error("manifest: tiles is not a list");
  }
  return {
    maxHeightM: numberField(json, "maxHeightM"),
    tiles: tiles.map((tile: unknown): ManifestTile => {
      if (typeof tile !== "object" || tile === null) {
        throw new Error("manifest: tile is not an object");
      }
      return {
        x: numberField(tile, "x"),
        y: numberField(tile, "y"),
        buildings: numberField(tile, "buildings"),
        bytes: numberField(tile, "bytes"),
        minX: numberField(tile, "minX"),
        minY: numberField(tile, "minY"),
        maxX: numberField(tile, "maxX"),
        maxY: numberField(tile, "maxY"),
      };
    }),
  };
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

/**
 * Tiles holding a building whose shadow can reach `area`:
 * those whose content bounds, swept by the tallest building's shadow, intersect it.
 * Shadows point away from the sun, so only tiles on the sun's side of the area count.
 */
export function tilesReaching<T extends TileExtent>(
  manifest: { maxHeightM: number; tiles: readonly T[] },
  area: Bounds,
  sun: SunPosition,
  maxShadowLengthM: number = DEFAULT_MAX_SHADOW_LENGTH_M,
): T[] {
  if (!isSunUp(sun)) {
    return [];
  }
  // The offset is largest in degrees of longitude at the area's most poleward edge.
  const lat = Math.max(Math.abs(area.south), Math.abs(area.north));
  const offset = offsetDegrees(manifest.maxHeightM, sun, maxShadowLengthM, lat);
  return manifest.tiles.filter((tile) => {
    const originX = tile.x * TILE_UNITS;
    const originY = tile.y * TILE_UNITS;
    const content: Bounds = {
      west: gridToLng(originX + tile.minX),
      south: gridToLat(originY + tile.maxY),
      east: gridToLng(originX + tile.maxX),
      north: gridToLat(originY + tile.minY),
    };
    return intersects(sweep(content, offset), area);
  });
}

/** Buildings of the tiles whose own shadow (footprint swept by its offset) intersects `area`. */
export function buildingsReaching(
  tiles: readonly DecodedTile[],
  area: Bounds,
  sun: SunPosition,
  maxShadowLengthM: number = DEFAULT_MAX_SHADOW_LENGTH_M,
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
    const { bounds } = tile;
    tile.buildings.forEach((building, i) => {
      const length = Math.min(building.heightM / tanAltitude, maxShadowLengthM);
      const box: Bounds = {
        west: bounds[4 * i] ?? 0,
        south: bounds[4 * i + 1] ?? 0,
        east: bounds[4 * i + 2] ?? 0,
        north: bounds[4 * i + 3] ?? 0,
      };
      if (intersects(sweep(box, [unitLng * length, unitLat * length]), area)) {
        result.push(building);
      }
    });
  }
  return result;
}

/** Fetches one tile's bytes, or rejects. */
export type TileFetcher = (x: number, y: number) => Promise<Uint8Array>;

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
    private readonly decode: (data: Uint8Array) => T,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  get(x: number, y: number): Promise<T> {
    const key = `${x}/${y}`;
    const cached = this.entries.get(key);
    if (cached !== undefined) {
      // Re-insert to mark it most recently used.
      this.entries.delete(key);
      this.entries.set(key, cached);
      return cached;
    }
    const loading = this.fetchTile(x, y).then(this.decode);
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
}

/**
 * Decoded tiles kept in memory.
 * A dense tile decodes to roughly 1 to 2 MB of JavaScript arrays,
 * and a phone-sized view with its shadow margin needs up to about 12 tiles (Midtown at zoom 15),
 * so this keeps two views' worth without holding tens of megabytes on a phone.
 */
export const TILE_CACHE_CAPACITY = 24;

/** The building data of one release: its manifest, version, and tile cache. */
export interface BuildingData {
  manifest: Manifest;
  /** {@link manifestVersion} of the manifest, appended to tile URLs as `?v=`. */
  version: string;
  tiles: TileCache<DecodedTile>;
}

/** Minimal `fetch`, so tests can pass a fake. */
export type Fetch = (url: string) => Promise<Response>;

/**
 * Load the manifest under `dataUrl` (e.g. `/sunlight/data/buildings/`)
 * and set up fetching its tiles as `<dataUrl>15/<x>/<y>.bin?v=<version>`.
 * Rejects when the manifest is missing or unreadable (e.g. no data release yet).
 */
export async function loadBuildingData(
  dataUrl: string,
  fetchFn: Fetch = (url) => fetch(url),
  capacity: number = TILE_CACHE_CAPACITY,
): Promise<BuildingData> {
  const { text, version } = await fetchManifest(dataUrl, fetchFn);
  const manifest = parseManifest(JSON.parse(text));
  const tiles = new TileCache(versionedTileFetcher(dataUrl, version, fetchFn), capacity, decodeTile);
  return { manifest, version, tiles };
}

/** Fetch `<dataUrl>manifest.json`'s text and its {@link manifestVersion}; rejects when it's missing. */
export async function fetchManifest(dataUrl: string, fetchFn: Fetch): Promise<{ text: string; version: string }> {
  const response = await fetchFn(`${dataUrl}manifest.json`);
  if (!response.ok) {
    throw new Error(`manifest: HTTP ${response.status}`);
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

/** Buildings that can shade an area, and how many of the tiles needed couldn't be loaded. */
export interface AreaBuildings {
  buildings: Building[];
  tiles: number;
  failedTiles: number;
}

/** Fetch (or reuse) every tile reaching `area` and pick the buildings whose shadows reach it. */
export async function buildingsForArea(
  data: BuildingData,
  area: Bounds,
  sun: SunPosition,
  maxShadowLengthM: number = DEFAULT_MAX_SHADOW_LENGTH_M,
): Promise<AreaBuildings> {
  const entries = tilesReaching(data.manifest, area, sun, maxShadowLengthM);
  const results = await Promise.allSettled(entries.map((entry) => data.tiles.get(entry.x, entry.y)));
  const tiles: DecodedTile[] = [];
  for (const result of results) {
    if (result.status === "fulfilled") {
      tiles.push(result.value);
    }
  }
  return {
    buildings: buildingsReaching(tiles, area, sun, maxShadowLengthM),
    tiles: entries.length,
    failedTiles: entries.length - tiles.length,
  };
}
