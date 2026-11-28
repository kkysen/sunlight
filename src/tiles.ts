import type { Building } from "./buildings";

/**
 * Decoder for the pipeline's `SLB1` building tiles
 * (see `pipeline/README.md`, "Tile format (`SLB1`)"),
 * a line-by-line port of `pipeline/tileformat.py`'s `decode_tile`.
 */

/** Zoom of the building tiles. */
export const TILE_ZOOM = 15;
/** Zoom of the integer coordinate grid the vertices are stored on. */
export const COORD_ZOOM = 31;
/** Grid units on a side of one tile: 2^(31 - 15). */
export const TILE_UNITS = 2 ** (COORD_ZOOM - TILE_ZOOM);
const WORLD_UNITS = 2 ** COORD_ZOOM;

const MAGIC = [0x53, 0x4c, 0x42, 0x31];

/** A decoded tile: its address and its buildings. */
export interface DecodedTile {
  z: number;
  x: number;
  y: number;
  /**
   * One entry per polygon: a building with several separate parts in the tile
   * becomes several `Building`s with the same height.
   * Rings are not closed (the first vertex is not repeated).
   */
  buildings: Building[];
  /**
   * Bounding box of each entry of `buildings`' outer ring, 4 numbers per building:
   * west, south, east, north, in degrees.
   */
  bounds: Float64Array;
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

/** Decode an `SLB1` tile into buildings with `[lng, lat]` rings and heights in meters. */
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
  const originX = x * TILE_UNITS;
  const originY = y * TILE_UNITS;
  // The cursor carries over across rings, polygons, and buildings.
  let cx = 0;
  let cy = 0;
  const buildings: Building[] = [];
  const bounds: number[] = [];
  for (let b = 0; b < count; b++) {
    const heightM = r.varint() / 10;
    const polygonCount = r.varint();
    for (let p = 0; p < polygonCount; p++) {
      const rings: Building["rings"] = [];
      const ringCount = r.varint();
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let k = 0; k < ringCount; k++) {
        const n = r.varint();
        const ring: Array<[number, number]> = [];
        for (let i = 0; i < n; i++) {
          cx += r.svarint();
          cy += r.svarint();
          if (k === 0) {
            minX = Math.min(minX, cx);
            minY = Math.min(minY, cy);
            maxX = Math.max(maxX, cx);
            maxY = Math.max(maxY, cy);
          }
          ring.push([gridToLng(originX + cx), gridToLat(originY + cy)]);
        }
        rings.push(ring);
      }
      buildings.push({ rings, heightM });
      // Grid y grows south, so the grid's max y is the south edge.
      bounds.push(
        gridToLng(originX + minX),
        gridToLat(originY + maxY),
        gridToLng(originX + maxX),
        gridToLat(originY + minY),
      );
    }
  }
  if (r.pos !== data.length) {
    throw new Error(`${data.length - r.pos} trailing bytes in SLB1 tile`);
  }
  return { z, x, y, buildings, bounds: Float64Array.from(bounds) };
}
