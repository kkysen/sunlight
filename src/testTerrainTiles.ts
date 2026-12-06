/** Test helper: encode `SLE1` tiles by hand, mirroring `pipeline/terrainformat.py`'s `encode_tile`. */
import { TERRAIN_SAMPLES } from "./terrainTiles";
import { svarint, varint } from "./testTiles";

export const SAMPLES = TERRAIN_SAMPLES;

/** A `SAMPLES` by `SAMPLES` grid of decimeters, rows from the north, built from `at(row, col)`. */
export function terrainGrid(at: (row: number, col: number) => number): Int16Array {
  const values = new Int16Array(SAMPLES * SAMPLES);
  for (let r = 0; r < SAMPLES; r++) {
    for (let c = 0; c < SAMPLES; c++) {
      values[r * SAMPLES + c] = at(r, c);
    }
  }
  return values;
}

export interface TerrainEncodeOptions {
  /** The header's zoom, and its samples per side (which also sizes the residuals). */
  z?: number;
  n?: number;
  /** Bytes put after the last residual. */
  extra?: number[];
}

/** Encode `values` (`n` by `n`, decimeters, `TERRAIN_NODATA` for none) as the tile at `x`, `y`. */
export function encodeTerrain(
  x: number,
  y: number,
  values: ArrayLike<number>,
  { z = 15, n = SAMPLES, extra = [] }: TerrainEncodeOptions = {},
): Uint8Array<ArrayBuffer> {
  const bytes = [0x53, 0x4c, 0x45, 0x31, ...varint(z), ...varint(x), ...varint(y), ...varint(n)];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      const at = (rr: number, cc: number): number => (rr < 0 || cc < 0 ? 0 : (values[rr * n + cc] as number));
      bytes.push(...svarint(at(r, c) - at(r, c - 1) - at(r - 1, c) + at(r - 1, c - 1)));
    }
  }
  bytes.push(...extra);
  return Uint8Array.from(bytes);
}

