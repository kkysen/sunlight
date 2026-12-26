/** Test helper: encode `SLB2` tiles by hand, following the layout in `pipeline/README.md`. */
import { GRID_UNITS } from "./tiles";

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

/** A tile building: height in decimeters, then polygons of rings of absolute tile-local points, in grid units. */
export type TestBuilding = [heightDm: number, polygons: Array<Array<Array<[number, number]>>>];

/** A column of positions as deltas, in steps of `GRID_UNITS`, to which they're rounded. */
function deltas(positions: number[]): number[] {
  const steps = positions.map((position) => Math.round(position / GRID_UNITS));
  return steps.flatMap((step, i) => svarint(step - (steps[i - 1] ?? 0)));
}

/** Encode a tile by hand, following the README's layout. */
export function encode(x: number, y: number, buildings: TestBuilding[]): Uint8Array<ArrayBuffer> {
  const polygons = buildings.flatMap(([, parts]) => parts);
  const rings = polygons.flat();
  const points = rings.flat();
  return Uint8Array.from([
    0x53, 0x4c, 0x42, 0x32, ...varint(15), ...varint(x), ...varint(y), ...varint(buildings.length),
    ...buildings.flatMap(([heightDm]) => varint(heightDm)),
    ...buildings.flatMap(([, parts]) => varint(parts.length)),
    ...polygons.flatMap((polygon) => varint(polygon.length)),
    ...rings.flatMap((ring) => varint(ring.length)),
    ...deltas(points.map(([px]) => px)),
    ...deltas(points.map(([, py]) => py)),
  ]);
}
