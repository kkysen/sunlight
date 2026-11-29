import type { Building } from "./buildings";

/**
 * Decoder for the pipeline's `SLB1` building tiles
 * (see `pipeline/README.md`, "Tile format (`SLB1`)"),
 * following `pipeline/tileformat.py`'s `decode_tile` line by line,
 * but writing the buildings into flat arrays rather than one object per building and point.
 */

/** Zoom of the building tiles. */
export const TILE_ZOOM = 15;
/** Zoom of the integer coordinate grid the vertices are stored on. */
export const COORD_ZOOM = 31;
/** Grid units on a side of one tile: 2^(31 - 15). */
export const TILE_UNITS = 2 ** (COORD_ZOOM - TILE_ZOOM);
const WORLD_UNITS = 2 ** COORD_ZOOM;

const MAGIC = [0x53, 0x4c, 0x42, 0x31];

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

  /** How many buildings the tile has. */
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

/** Varint reader shared by the `SLB1` and `SLW1` decoders. */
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

/** A copy of `array` with room for `length` entries. */
function grown<T extends Float64Array | Uint32Array>(array: T, length: number): T {
  const copy = new (array.constructor as new (length: number) => T)(length);
  copy.set(array);
  return copy;
}

/**
 * Decode an `SLB1` tile into flat typed arrays of `[lng, lat]` points, bounds, and heights in meters,
 * read one building at a time through `TileBuilding` views.
 */
export function decodeTile(data: Uint8Array): DecodedTile {
  if (data.length < 4 || MAGIC.some((byte, i) => data[i] !== byte)) {
    throw new Error("not an SLB1 tile");
  }
  const r = new Reader(data);
  r.pos = 4;
  const z = r.varint();
  const x = r.varint();
  const y = r.varint();
  const count = r.varint();
  // Each building takes at least two bytes, its height and polygon count.
  if (2 * count > data.length - r.pos) {
    throw new Error("truncated tile");
  }
  const originX = x * TILE_UNITS;
  const originY = y * TILE_UNITS;
  // Sized for one polygon of one ring per building and grown as needed, then cut to size at the end.
  let heights = new Float64Array(count);
  let bounds = new Float64Array(4 * count);
  let ringStarts = new Uint32Array(count + 1);
  let pointStarts = new Uint32Array(count + 1);
  // Each point takes at least two bytes, its two deltas.
  const coords = new Float64Array(data.length);
  let polygons = 0;
  let rings = 0;
  let points = 0;
  // The cursor carries over across rings, polygons, and buildings.
  let cx = 0;
  let cy = 0;
  for (let b = 0; b < count; b++) {
    const heightM = r.varint() / 10;
    const polygonCount = r.varint();
    for (let p = 0; p < polygonCount; p++) {
      if (polygons === heights.length) {
        heights = grown(heights, 2 * polygons + 1);
        bounds = grown(bounds, 4 * heights.length);
        ringStarts = grown(ringStarts, heights.length + 1);
      }
      const ringCount = r.varint();
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let k = 0; k < ringCount; k++) {
        if (rings + 1 === pointStarts.length) {
          pointStarts = grown(pointStarts, 2 * pointStarts.length);
        }
        const n = r.varint();
        if (2 * (points + n) > data.length) {
          throw new Error("truncated tile");
        }
        for (let i = 0; i < n; i++) {
          cx += r.svarint();
          cy += r.svarint();
          if (k === 0) {
            minX = Math.min(minX, cx);
            minY = Math.min(minY, cy);
            maxX = Math.max(maxX, cx);
            maxY = Math.max(maxY, cy);
          }
          coords[2 * points] = gridToLng(originX + cx);
          coords[2 * points + 1] = gridToLat(originY + cy);
          points += 1;
        }
        rings += 1;
        pointStarts[rings] = points;
      }
      heights[polygons] = heightM;
      // Grid y grows south, so the grid's max y is the south edge.
      bounds[4 * polygons] = gridToLng(originX + minX);
      bounds[4 * polygons + 1] = gridToLat(originY + maxY);
      bounds[4 * polygons + 2] = gridToLng(originX + maxX);
      bounds[4 * polygons + 3] = gridToLat(originY + minY);
      polygons += 1;
      ringStarts[polygons] = rings;
    }
  }
  if (r.pos !== data.length) {
    throw new Error(`${data.length - r.pos} trailing bytes in SLB1 tile`);
  }
  return new DecodedTile(
    z,
    x,
    y,
    heights.slice(0, polygons),
    bounds.slice(0, 4 * polygons),
    ringStarts.slice(0, polygons + 1),
    pointStarts.slice(0, rings + 1),
    coords.slice(0, 2 * points),
  );
}
