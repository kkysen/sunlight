/** Test helper: encode `SLB1` tiles by hand, following the layout in `pipeline/README.md`. */

/** LEB128, as the pipeline writes it. */
export function varint(n: number): number[] {
  const out: number[] = [];
  let rest = n;
  while (rest >= 0x80) {
    out.push((rest % 128) | 0x80);
    rest = Math.floor(rest / 128);
  }
  out.push(rest);
  return out;
}

export function svarint(n: number): number[] {
  return varint(n >= 0 ? 2 * n : -2 * n - 1);
}

/** A tile building: height in decimeters, then polygons of rings of absolute tile-local points. */
export type TestBuilding = [heightDm: number, polygons: Array<Array<Array<[number, number]>>>];

/** Encode a tile by hand, following the README's layout. */
export function encode(x: number, y: number, buildings: TestBuilding[]): Uint8Array<ArrayBuffer> {
  const bytes = [0x53, 0x4c, 0x42, 0x31, ...varint(15), ...varint(x), ...varint(y)];
  bytes.push(...varint(buildings.length));
  let cx = 0;
  let cy = 0;
  for (const [heightDm, polygons] of buildings) {
    bytes.push(...varint(heightDm), ...varint(polygons.length));
    for (const rings of polygons) {
      bytes.push(...varint(rings.length));
      for (const ring of rings) {
        bytes.push(...varint(ring.length));
        for (const [px, py] of ring) {
          bytes.push(...svarint(px - cx), ...svarint(py - cy));
          cx = px;
          cy = py;
        }
      }
    }
  }
  return Uint8Array.from(bytes);
}
