import {
  checkedDecoder,
  fetchManifest,
  TILE_CACHE_CAPACITY,
  TileCache,
  versionedTileFetcher,
  type Fetch,
} from "./tileSource";
import { Reader, TILE_UNITS, TILE_ZOOM } from "./tiles";

/**
 * Terrain tiles (`SLE1`, see `pipeline/TERRAIN.md`): their decoder, manifest, and ground heights.
 * `decodeTerrainTile` ports `pipeline/terrainformat.py`'s `decode_tile`,
 * and `TerrainField.groundAt` its `elevation_at`.
 */

const MAGIC = [0x53, 0x4c, 0x45, 0x31];

/** Cells per tile side; a tile holds one more sample than that per side, on the cells' corners. */
export const TERRAIN_CELLS = 256;
export const TERRAIN_SAMPLES = TERRAIN_CELLS + 1;
/** World grid units (zoom 31) per cell: 256, about 3.6 m at NYC's latitude. */
export const CELL_UNITS = TILE_UNITS / TERRAIN_CELLS;
/** The elevation, in decimeters, of a sample with no data. */
export const TERRAIN_NODATA = -32768;
/** Cells per side of a block whose lowest and highest samples are kept. */
export const BLOCK_CELLS = 8;
/** Blocks per tile side (each is {@link BLOCK_CELLS} cells, so neighbors share their edge samples). */
export const BLOCKS = TERRAIN_CELLS / BLOCK_CELLS;

/**
 * The lowest ground, in meters above NAVD88, that anything stands on.
 * The tiles are topobathymetric: a river's surface or bottom reads below any shore, down to -15 m,
 * which would stretch shadows over the water.
 * `pipeline/terrain_floor.py` measures it as the 0.01th percentile of the terrain at the nodes
 * of every edge that isn't a bridge, tunnel, indoor, covered, or an elevator, rounded down to a meter (-1 m).
 * The minimum is not used: it is -10.5 m, a construction pit in the 2017 LiDAR
 * around the Perelman Performing Arts Center (Greenwich St and Vesey St), not today's ground.
 * See `pipeline/TERRAIN.md`.
 */
export const GROUND_FLOOR_M = -1;

/** A varint is at most this many bytes (a `uint64`). */
const MAX_VARINT_BYTES = 10;
/** The planar predictor's residuals of any int16 elevations are far below this. */
const MAX_RESIDUAL = 2 ** 32;

export interface DecodedTerrainTile {
  x: number;
  y: number;
  /** How many of the tile's samples had no data in the file (and were filled). */
  noData: number;
  /**
   * `TERRAIN_SAMPLES` squared elevations in decimeters, rows from the north, each from the west.
   * Samples with no data hold the nearest sample that has some.
   */
  values: Int16Array;
  /** `BLOCKS` squared lowest decimeters of each block's samples, rows from the north. */
  blockMin: Int16Array;
  /** The same blocks' highest decimeters. */
  blockMax: Int16Array;
}

/** Read `out.length` zigzag varints from `start` into `out` (as signed residuals); returns the position after them. */
function readResiduals(data: Uint8Array, start: number, out: Float64Array): number {
  let pos = start;
  for (let i = 0; i < out.length; i++) {
    let u = 0;
    let scale = 1;
    let bytes = 0;
    for (;;) {
      const byte = data[pos];
      if (byte === undefined) {
        throw new Error("truncated tile");
      }
      pos += 1;
      bytes += 1;
      if (bytes > MAX_VARINT_BYTES) {
        throw new Error(`varint longer than ${MAX_VARINT_BYTES} bytes`);
      }
      u += (byte & 0x7f) * scale;
      if (byte < 0x80) {
        break;
      }
      scale *= 128;
    }
    if (u >= 2 * MAX_RESIDUAL) {
      throw new Error("elevation out of range");
    }
    out[i] = u % 2 === 0 ? u / 2 : -(u + 1) / 2;
  }
  return pos;
}

/**
 * Replace each `TERRAIN_NODATA` sample with the nearest valid one (by steps along rows and columns,
 * a breadth-first search from the valid samples in row-major order, each expanding up, left, right, then down,
 * so the first to reach a sample wins a tie), so ground is never unknown inside a loaded tile.
 */
function fillNoData(values: Int16Array): void {
  const queue = new Int32Array(values.length);
  const source = new Int32Array(values.length).fill(-1);
  let tail = 0;
  for (let i = 0; i < values.length; i++) {
    if (values[i] !== TERRAIN_NODATA) {
      source[i] = i;
      queue[tail++] = i;
    }
  }
  if (tail === 0) {
    throw new Error("terrain tile has no data");
  }
  const n = TERRAIN_SAMPLES;
  for (let head = 0; head < tail; head++) {
    const i = queue[head] as number;
    const from = source[i] as number;
    const col = i % n;
    // Up, left, right, then down: the order that breaks a tie.
    if (i >= n && source[i - n] === -1) {
      source[i - n] = from;
      queue[tail++] = i - n;
    }
    if (col > 0 && source[i - 1] === -1) {
      source[i - 1] = from;
      queue[tail++] = i - 1;
    }
    if (col < n - 1 && source[i + 1] === -1) {
      source[i + 1] = from;
      queue[tail++] = i + 1;
    }
    if (i + n < values.length && source[i + n] === -1) {
      source[i + n] = from;
      queue[tail++] = i + n;
    }
  }
  for (let i = 0; i < values.length; i++) {
    values[i] = values[source[i] as number] as number;
  }
}

/** The lowest and highest sample of each `BLOCK_CELLS` squared block of cells (blocks share their edge samples). */
function blockRanges(values: Int16Array): { blockMin: Int16Array; blockMax: Int16Array } {
  const blockMin = new Int16Array(BLOCKS * BLOCKS);
  const blockMax = new Int16Array(BLOCKS * BLOCKS);
  for (let br = 0; br < BLOCKS; br++) {
    for (let bc = 0; bc < BLOCKS; bc++) {
      let lo = Infinity;
      let hi = -Infinity;
      for (let r = br * BLOCK_CELLS; r <= (br + 1) * BLOCK_CELLS; r++) {
        for (let c = bc * BLOCK_CELLS; c <= (bc + 1) * BLOCK_CELLS; c++) {
          const v = values[r * TERRAIN_SAMPLES + c] as number;
          lo = Math.min(lo, v);
          hi = Math.max(hi, v);
        }
      }
      blockMin[br * BLOCKS + bc] = lo;
      blockMax[br * BLOCKS + bc] = hi;
    }
  }
  return { blockMin, blockMax };
}

/** Decode an `SLE1` tile. */
export function decodeTerrainTile(data: Uint8Array): DecodedTerrainTile {
  if (data.length < 4 || MAGIC.some((byte, i) => data[i] !== byte)) {
    throw new Error("not an SLE1 tile");
  }
  const reader = new Reader(data);
  reader.pos = 4;
  const z = reader.varint();
  const x = reader.varint();
  const y = reader.varint();
  const n = reader.varint();
  if (z !== TILE_ZOOM) {
    throw new Error(`terrain tile zoom ${z}, expected ${TILE_ZOOM}`);
  }
  if (n !== TERRAIN_SAMPLES) {
    throw new Error(`terrain tile has ${n} samples per side, expected ${TERRAIN_SAMPLES}`);
  }
  const residuals = new Float64Array(n * n);
  const end = readResiduals(data, reader.pos, residuals);
  if (end !== data.length) {
    throw new Error(`expected ${n * n} samples, got more`);
  }
  // Undo the planar predictor: the residuals are the values' mixed second difference,
  // so a running sum down each column, summed along each row, gives the values.
  const columnSums = new Float64Array(n);
  const values = new Int16Array(n * n);
  let noData = 0;
  for (let r = 0; r < n; r++) {
    let rowSum = 0;
    for (let c = 0; c < n; c++) {
      const columnSum = (columnSums[c] as number) + (residuals[r * n + c] as number);
      columnSums[c] = columnSum;
      rowSum += columnSum;
      if (rowSum < TERRAIN_NODATA || rowSum > 32767) {
        throw new Error("elevation out of range");
      }
      values[r * n + c] = rowSum;
      if (rowSum === TERRAIN_NODATA) {
        noData += 1;
      }
    }
  }
  if (noData > 0) {
    fillNoData(values);
  }
  return { x, y, noData, values, ...blockRanges(values) };
}

/** One tile of the terrain manifest. */
export interface TerrainManifestTile {
  x: number;
  y: number;
  bytes: number;
  /** The tile's lowest and highest elevation in decimeters, ignoring samples with no data. */
  minDm: number;
  maxDm: number;
  /** How many of its samples have no data. */
  noData: number;
}

/** The parts of the terrain manifest the app uses. */
export interface TerrainManifest {
  tiles: TerrainManifestTile[];
}

function numberField(record: object, key: string): number {
  const value: unknown = (record as Record<string, unknown>)[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`terrain manifest: ${key} is not a number`);
  }
  return value;
}

/** Validate a parsed terrain `manifest.json`; throws on anything this app can't read. */
export function parseTerrainManifest(json: unknown): TerrainManifest {
  if (typeof json !== "object" || json === null) {
    throw new Error("terrain manifest: not an object");
  }
  const record = json as Record<string, unknown>;
  if (
    record["format"] !== "SLE1" || record["tileZoom"] !== TILE_ZOOM || record["coordZoom"] !== 31
    || record["cells"] !== TERRAIN_CELLS || record["noData"] !== TERRAIN_NODATA
  ) {
    throw new Error("terrain manifest: unsupported format");
  }
  const tiles = record["tiles"];
  if (!Array.isArray(tiles)) {
    throw new Error("terrain manifest: tiles is not a list");
  }
  return {
    tiles: tiles.map((tile: unknown): TerrainManifestTile => {
      if (typeof tile !== "object" || tile === null) {
        throw new Error("terrain manifest: tile is not an object");
      }
      return {
        x: numberField(tile, "x"),
        y: numberField(tile, "y"),
        bytes: numberField(tile, "bytes"),
        minDm: numberField(tile, "minDm"),
        maxDm: numberField(tile, "maxDm"),
        noData: numberField(tile, "noData"),
      };
    }),
  };
}

/** The terrain data of one release: its manifest, version, and tile cache. */
export interface TerrainData {
  manifest: TerrainManifest;
  /** The manifest's hash, appended to tile URLs as `?v=`. */
  version: string;
  tiles: TileCache<DecodedTerrainTile>;
}

/**
 * Load the terrain manifest under `dataUrl` (e.g. `/sunlight/data/terrain/`),
 * fetching tiles as `<dataUrl>15/<x>/<y>.bin?v=<version>` like the building tiles.
 * A tile is checked against the manifest's byte length, address, and count of samples with no data.
 * Rejects when the manifest is missing or unreadable.
 */
export async function loadTerrainData(
  dataUrl: string,
  fetchFn: Fetch = (url, init) => fetch(url, init),
  capacity: number = TILE_CACHE_CAPACITY,
  onMismatch?: () => void,
): Promise<TerrainData> {
  const { text, version } = await fetchManifest(dataUrl, fetchFn);
  const manifest = parseTerrainManifest(JSON.parse(text));
  const decode = checkedDecoder(manifest.tiles, decodeTerrainTile, (tile, entry) => tile.noData === entry.noData, onMismatch);
  const tiles = new TileCache(versionedTileFetcher(dataUrl, version, fetchFn), capacity, decode);
  return { manifest, version, tiles };
}

/** A box in world grid units (zoom 31). */
export interface GridBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/**
 * Ground heights in meters at world grid points (zoom 31), as shadows in 3D read them:
 * a {@link TerrainField}, or in tests any surface given by a formula.
 */
export interface Ground {
  /** The ground at a world grid point, or `NaN` where it isn't known. */
  groundAt(X: number, Y: number): number;
  /**
   * Bounds on the ground that can be read inside `box`: no known point of it is lower than `minM` or higher than `maxM`;
   * `null` when none of it is known.
   */
  rangeIn(box: GridBox): { minM: number; maxM: number } | null;
  /**
   * A lower bound on the ground that can be read inside `box`, cheaper and possibly lower than `rangeIn`'s for a large box,
   * or `NaN` when none of it is known.
   */
  lowestIn(box: GridBox): number;
}

/** Blocks per side of a superblock, whose lowest sample {@link TerrainField.lowestIn} keeps. */
const SUPER_BLOCKS = 4;
/** Superblocks per tile side. */
const SUPERS = BLOCKS / SUPER_BLOCKS;
/** Most blocks {@link TerrainField.lowestIn} reads in one tile before it reads superblocks instead. */
const MAX_BLOCK_READS = 16;

/**
 * Ground heights from a set of decoded terrain tiles.
 * Heights are meters above NAVD88, never below {@link GROUND_FLOOR_M}.
 */
export class TerrainField implements Ground {
  /** Keyed by `tileKey`: a number, since a string made for every lookup costs more than the lookup. */
  private readonly tiles = new Map<number, DecodedTerrainTile>();
  /** Per tile, the lowest sample of each superblock, made when first read. */
  private readonly superMins = new Map<number, Int16Array>();

  constructor(tiles: Iterable<DecodedTerrainTile>) {
    for (const tile of tiles) {
      this.tiles.set(tileKey(tile.x, tile.y), tile);
    }
  }

  /** The tile at a tile address, if it's loaded. */
  tileAt(tx: number, ty: number): DecodedTerrainTile | undefined {
    return this.tiles.get(tileKey(tx, ty));
  }

  loadedTiles(): Iterable<DecodedTerrainTile> {
    return this.tiles.values();
  }

  /** Whether every one of `tiles` (the very same decoded ones) is loaded. */
  hasAll(tiles: Iterable<DecodedTerrainTile>): boolean {
    for (const tile of tiles) {
      if (this.tiles.get(tileKey(tile.x, tile.y)) !== tile) {
        return false;
      }
    }
    return true;
  }

  /**
   * The ground at a world grid point, bilinear between the four samples around it (all in one tile),
   * or `NaN` outside the loaded tiles.
   * Two tiles agree at their shared edge where the data is valid;
   * where both have `TERRAIN_NODATA` there, each fills its own, so they may differ.
   */
  groundAt(X: number, Y: number): number {
    const tx = Math.floor(X / TILE_UNITS);
    const ty = Math.floor(Y / TILE_UNITS);
    const tile = this.tiles.get(tileKey(tx, ty));
    if (tile === undefined) {
      return NaN;
    }
    const col = (X - tx * TILE_UNITS) / CELL_UNITS;
    const row = (Y - ty * TILE_UNITS) / CELL_UNITS;
    const c0 = Math.min(Math.floor(col), TERRAIN_CELLS - 1);
    const r0 = Math.min(Math.floor(row), TERRAIN_CELLS - 1);
    const fc = col - c0;
    const fr = row - r0;
    const i = r0 * TERRAIN_SAMPLES + c0;
    const v = tile.values;
    const top = (v[i] as number) * (1 - fc) + (v[i + 1] as number) * fc;
    const bottom = (v[i + TERRAIN_SAMPLES] as number) * (1 - fc) + (v[i + TERRAIN_SAMPLES + 1] as number) * fc;
    return Math.max((top * (1 - fr) + bottom * fr) / 10, GROUND_FLOOR_M);
  }

  /**
   * The lowest and highest ground in meters that can be read inside `box`:
   * the extremes of every block of cells the box touches, in the loaded tiles (so a bound, not exact),
   * or `null` when no loaded tile touches it.
   */
  rangeIn(box: GridBox): { minM: number; maxM: number } | null {
    let lo = Infinity;
    let hi = -Infinity;
    const block = BLOCK_CELLS * CELL_UNITS;
    for (let ty = Math.floor(box.minY / TILE_UNITS); ty <= Math.floor(box.maxY / TILE_UNITS); ty++) {
      for (let tx = Math.floor(box.minX / TILE_UNITS); tx <= Math.floor(box.maxX / TILE_UNITS); tx++) {
        const tile = this.tiles.get(tileKey(tx, ty));
        if (tile === undefined) {
          continue;
        }
        const originX = tx * TILE_UNITS;
        const originY = ty * TILE_UNITS;
        const c0 = blockIndex((box.minX - originX) / block);
        const c1 = blockIndex((box.maxX - originX) / block);
        const r0 = blockIndex((box.minY - originY) / block);
        const r1 = blockIndex((box.maxY - originY) / block);
        for (let r = r0; r <= r1; r++) {
          for (let c = c0; c <= c1; c++) {
            lo = Math.min(lo, tile.blockMin[r * BLOCKS + c] as number);
            hi = Math.max(hi, tile.blockMax[r * BLOCKS + c] as number);
          }
        }
      }
    }
    if (lo > hi) {
      return null;
    }
    return { minM: Math.max(lo / 10, GROUND_FLOOR_M), maxM: Math.max(hi / 10, GROUND_FLOOR_M) };
  }

  /**
   * A lower bound on the ground inside `box`: the lowest of every block it touches in the loaded tiles,
   * or, where that would mean reading more than {@link MAX_BLOCK_READS} blocks of a tile, of every superblock of 4 by 4 blocks
   * it touches (so up to a superblock, about 116 m, beyond the box); `NaN` when no loaded tile touches it.
   * Shadows read it for every building and tree of every time slice, where `rangeIn` over a long shadow's box reads hundreds of blocks.
   */
  lowestIn(box: GridBox): number {
    const { tiles, superMins } = this;
    let lo = Infinity;
    const block = BLOCK_CELLS * CELL_UNITS;
    for (let ty = Math.floor(box.minY / TILE_UNITS); ty <= Math.floor(box.maxY / TILE_UNITS); ty++) {
      for (let tx = Math.floor(box.minX / TILE_UNITS); tx <= Math.floor(box.maxX / TILE_UNITS); tx++) {
        const key = tileKey(tx, ty);
        const tile = tiles.get(key);
        if (tile === undefined) {
          continue;
        }
        const originX = tx * TILE_UNITS;
        const originY = ty * TILE_UNITS;
        const c0 = blockIndex((box.minX - originX) / block);
        const c1 = blockIndex((box.maxX - originX) / block);
        const r0 = blockIndex((box.minY - originY) / block);
        const r1 = blockIndex((box.maxY - originY) / block);
        if ((c1 - c0 + 1) * (r1 - r0 + 1) <= MAX_BLOCK_READS) {
          for (let r = r0; r <= r1; r++) {
            for (let c = c0; c <= c1; c++) {
              lo = Math.min(lo, tile.blockMin[r * BLOCKS + c] as number);
            }
          }
          continue;
        }
        let supers = superMins.get(key);
        if (supers === undefined) {
          supers = superblockMins(tile);
          superMins.set(key, supers);
        }
        const s0 = Math.floor(c0 / SUPER_BLOCKS);
        const s1 = Math.floor(c1 / SUPER_BLOCKS);
        for (let r = Math.floor(r0 / SUPER_BLOCKS); r <= Math.floor(r1 / SUPER_BLOCKS); r++) {
          for (let c = s0; c <= s1; c++) {
            lo = Math.min(lo, supers[r * SUPERS + c] as number);
          }
        }
      }
    }
    return lo === Infinity ? NaN : Math.max(lo / 10, GROUND_FLOOR_M);
  }
}

/** The lowest block minimum of each superblock of a tile. */
function superblockMins(tile: DecodedTerrainTile): Int16Array {
  const mins = new Int16Array(SUPERS * SUPERS).fill(32767);
  for (let r = 0; r < BLOCKS; r++) {
    for (let c = 0; c < BLOCKS; c++) {
      const i = Math.floor(r / SUPER_BLOCKS) * SUPERS + Math.floor(c / SUPER_BLOCKS);
      mins[i] = Math.min(mins[i] as number, tile.blockMin[r * BLOCKS + c] as number);
    }
  }
  return mins;
}

/** A tile address as one number: the world has 2^15 tiles a side at zoom 15, so a row's worth of columns is below 2^16. */
function tileKey(x: number, y: number): number {
  return y * 65536 + x;
}

/** The block a position (in blocks from the tile's edge) falls in, kept inside the tile. */
function blockIndex(position: number): number {
  return Math.min(Math.max(Math.floor(position), 0), BLOCKS - 1);
}
