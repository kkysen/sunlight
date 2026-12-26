import type { Building } from "./buildings";

/**
 * Decoder for the pipeline's `SLB2` building tiles
 * (see `pipeline/README.md`, "Tile format (`SLB2`)"),
 * reading the same columns as `pipeline/tileformat.py`'s `decode_tile`,
 * but writing the buildings into flat arrays rather than one object per building and point.
 */

/** Zoom of the building tiles. */
export const TILE_ZOOM = 15;
/** Zoom of the integer world grid that tiles' positions are in. */
export const COORD_ZOOM = 31;
/** Grid units on a side of one tile: 2^(31 - 15). */
export const TILE_UNITS = 2 ** (COORD_ZOOM - TILE_ZOOM);
const WORLD_UNITS = 2 ** COORD_ZOOM;
/** World grid units per step of the coarser grid building vertices are stored on: 5.7 cm in NYC. */
export const GRID_UNITS = 4;

const MAGIC = [0x53, 0x4c, 0x42, 0x32];

/** A box of tile-local grid units, each side inclusive. */
export interface GridExtent {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/**
 * A decoded tile: its address and its buildings, kept in flat typed arrays
 * rather than one object per building and point, so a decoded tile takes little more memory than its bytes.
 * Each polygon is one building: a building with several separate parts in the tile
 * becomes several buildings with the same height.
 * Rings are not closed (the first vertex is not repeated).
 */
export class DecodedTile {
  constructor(
    readonly z: number,
    readonly x: number,
    readonly y: number,
    /** How many buildings the tile was built from, before splitting those with several parts. */
    readonly buildingCount: number,
    /** The box of every point, holes' too; inverted infinities when there are none. */
    readonly extent: GridExtent,
    /** Height of each building, in meters. */
    readonly heights: Float64Array,
    /**
     * Bounding box of each building's outer ring, 4 numbers per building:
     * west, south, east, north, in degrees.
     */
    readonly bounds: Float64Array,
    /**
     * Building `i`'s rings are `ringStarts[i]` up to `ringStarts[i + 1]`, outer ring first;
     * one more entry than there are buildings.
     */
    readonly ringStarts: Uint32Array,
    /**
     * Ring `r`'s points are `pointStarts[r]` up to `pointStarts[r + 1]`;
     * one more entry than there are rings.
     */
    readonly pointStarts: Uint32Array,
    /** Point `p` is at longitude `coords[2 * p]` and latitude `coords[2 * p + 1]`, in degrees. */
    readonly coords: Float64Array,
  ) {}

  /** How many buildings the tile has, each part of one counted. */
  get count(): number {
    return this.heights.length;
  }

  /**
   * Building `i`, as a new object each time:
   * a view holds no data of its own, so code that keeps something per building keys it by tile and index
   * (as `FootprintCache` does), not by the view.
   */
  building(i: number): TileBuilding {
    if (!(i >= 0 && i < this.count && Number.isInteger(i))) {
      throw new RangeError(`no building ${i} in a tile of ${this.count}`);
    }
    return new TileBuilding(this, i);
  }

  /** Every building, in order: this makes a view of each, for tests and tools. */
  allBuildings(): TileBuilding[] {
    return Array.from({ length: this.count }, (_, i) => this.building(i));
  }
}

/** One building of a {@link DecodedTile}, read from the tile's arrays. */
export class TileBuilding implements Building {
  constructor(readonly tile: DecodedTile, readonly index: number) {}

  get heightM(): number {
    return this.tile.heights[this.index] ?? 0;
  }

  /**
   * The rings as `[lng, lat]` arrays, made anew on each read.
   * Code that reads many buildings reads the tile's arrays instead.
   */
  get rings(): Array<Array<[lng: number, lat: number]>> {
    const { ringStarts, pointStarts, coords } = this.tile;
    const rings: Array<Array<[number, number]>> = [];
    for (let r = ringStarts[this.index] ?? 0; r < (ringStarts[this.index + 1] ?? 0); r++) {
      const ring: Array<[number, number]> = [];
      for (let p = pointStarts[r] ?? 0; p < (pointStarts[r + 1] ?? 0); p++) {
        ring.push([coords[2 * p] ?? 0, coords[2 * p + 1] ?? 0]);
      }
      rings.push(ring);
    }
    return rings;
  }
}

/** Longitude of a world grid `X` (zoom-31 units, growing east). */
export function gridToLng(X: number): number {
  return (X / WORLD_UNITS) * 360 - 180;
}

/** Latitude of a world grid `Y` (zoom-31 units, growing south). */
export function gridToLat(Y: number): number {
  return (Math.atan(Math.sinh(Math.PI * (1 - (2 * Y) / WORLD_UNITS))) * 180) / Math.PI;
}

/** Web Mercator tile column at `zoom` holding a longitude (not clamped). */
export function lngToTileX(lng: number, zoom: number = TILE_ZOOM): number {
  return Math.floor(((lng + 180) / 360) * 2 ** zoom);
}

/** Web Mercator tile row at `zoom` holding a latitude (not clamped; rows count from the north). */
export function latToTileY(lat: number, zoom: number = TILE_ZOOM): number {
  const rad = (lat * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * 2 ** zoom);
}

/** Varint reader shared by the tile decoders. */
export class Reader {
  pos = 0;
  constructor(private readonly data: Uint8Array) {}

  /** LEB128, combined by multiplication so values up to 2^53 stay exact. */
  varint(): number {
    let result = 0;
    let scale = 1;
    for (;;) {
      const byte = this.data[this.pos];
      if (byte === undefined) {
        throw new Error("truncated tile");
      }
      this.pos += 1;
      result += (byte & 0x7f) * scale;
      if (byte < 0x80) {
        return result;
      }
      scale *= 128;
    }
  }

  /** Zigzag: even `u` is `u / 2`, odd `u` is `-(u + 1) / 2`. */
  svarint(): number {
    const u = this.varint();
    return u % 2 === 0 ? u / 2 : -(u + 1) / 2;
  }
}

/** The sum of a column of counts. */
function total(counts: Uint32Array): number {
  let sum = 0;
  for (let i = 0; i < counts.length; i++) {
    sum += counts[i] as number;
  }
  return sum;
}

/**
 * Decode an `SLB2` tile into flat typed arrays of `[lng, lat]` points, bounds, and heights in meters,
 * read one building at a time through `TileBuilding` views.
 */
export function decodeTile(data: Uint8Array): DecodedTile {
  if (data.length < 4 || MAGIC.some((byte, i) => data[i] !== byte)) {
    throw new Error("not an SLB2 tile");
  }
  const r = new Reader(data);
  r.pos = 4;
  const z = r.varint();
  const x = r.varint();
  const y = r.varint();
  // Every value takes at least a byte, which bounds each array's size before it's made.
  const requireBytes = (values: number): void => {
    if (values > data.length - r.pos) {
      throw new Error("truncated tile");
    }
  };
  const counts = (length: number): Uint32Array => {
    requireBytes(length);
    const column = new Uint32Array(length);
    for (let i = 0; i < length; i++) {
      column[i] = r.varint();
    }
    return column;
  };
  const buildingCount = r.varint();
  const heightsDm = counts(buildingCount);
  const polygonCounts = counts(buildingCount);
  const ringCounts = counts(total(polygonCounts));
  const pointCounts = counts(total(ringCounts));
  const points = total(pointCounts);
  requireBytes(2 * points);

  const originX = x * TILE_UNITS;
  const originY = y * TILE_UNITS;
  const coords = new Float64Array(2 * points);
  let gridMinX = Infinity;
  let gridMaxX = -Infinity;
  let cursor = 0;
  for (let p = 0; p < points; p++) {
    cursor += r.svarint();
    const gridX = cursor * GRID_UNITS;
    gridMinX = Math.min(gridMinX, gridX);
    gridMaxX = Math.max(gridMaxX, gridX);
    coords[2 * p] = gridToLng(originX + gridX);
  }
  let gridMinY = Infinity;
  let gridMaxY = -Infinity;
  cursor = 0;
  for (let p = 0; p < points; p++) {
    cursor += r.svarint();
    const gridY = cursor * GRID_UNITS;
    gridMinY = Math.min(gridMinY, gridY);
    gridMaxY = Math.max(gridMaxY, gridY);
    coords[2 * p + 1] = gridToLat(originY + gridY);
  }
  if (r.pos !== data.length) {
    throw new Error(`${data.length - r.pos} trailing bytes in SLB2 tile`);
  }

  const polygons = ringCounts.length;
  const heights = new Float64Array(polygons);
  const bounds = new Float64Array(4 * polygons);
  const ringStarts = new Uint32Array(polygons + 1);
  const pointStarts = new Uint32Array(pointCounts.length + 1);
  for (let ring = 0; ring < pointCounts.length; ring++) {
    pointStarts[ring + 1] = (pointStarts[ring] as number) + (pointCounts[ring] as number);
  }
  let polygon = 0;
  for (let b = 0; b < buildingCount; b++) {
    const heightM = (heightsDm[b] as number) / 10;
    for (let k = 0; k < (polygonCounts[b] as number); k++) {
      const outer = ringStarts[polygon] as number;
      const ringCount = ringCounts[polygon] as number;
      let west = Infinity;
      let south = Infinity;
      let east = -Infinity;
      let north = -Infinity;
      const end = ringCount === 0 ? 0 : pointStarts[outer + 1] as number;
      for (let p = pointStarts[outer] as number; p < end; p++) {
        const lng = coords[2 * p] as number;
        const lat = coords[2 * p + 1] as number;
        west = Math.min(west, lng);
        south = Math.min(south, lat);
        east = Math.max(east, lng);
        north = Math.max(north, lat);
      }
      heights[polygon] = heightM;
      bounds[4 * polygon] = west;
      bounds[4 * polygon + 1] = south;
      bounds[4 * polygon + 2] = east;
      bounds[4 * polygon + 3] = north;
      polygon += 1;
      ringStarts[polygon] = outer + ringCount;
    }
  }
  const extent = { minX: gridMinX, minY: gridMinY, maxX: gridMaxX, maxY: gridMaxY };
  return new DecodedTile(z, x, y, buildingCount, extent, heights, bounds, ringStarts, pointStarts, coords);
}
