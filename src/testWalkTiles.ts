/** Test helper: encode `SLW1` tiles by hand. */
import { svarint, varint } from "./testTiles";

/** A test edge: end node indices, `kindFlags`, and absolute interior vertices. */
export type TestEdge = [a: number, b: number, kindFlags: number, interior: Array<[number, number]>];

/** Encode an `SLW1` tile by hand, following `pipeline/WALK.md`'s layout. */
export function encodeWalk(
  x: number,
  y: number,
  nodes: Array<[number, number]>,
  edges: TestEdge[],
): Uint8Array<ArrayBuffer> {
  const bytes = [0x53, 0x4c, 0x57, 0x31, ...varint(15), ...varint(x), ...varint(y)];
  bytes.push(...varint(nodes.length));
  let cx = 0;
  let cy = 0;
  for (const [px, py] of nodes) {
    bytes.push(...svarint(px - cx), ...svarint(py - cy));
    cx = px;
    cy = py;
  }
  bytes.push(...varint(edges.length));
  let previousA = 0;
  for (const [a, b, kindFlags, interior] of edges) {
    bytes.push(...varint(a - previousA), ...varint(b - a), ...varint(kindFlags), ...varint(interior.length));
    previousA = a;
    let [vx, vy] = nodes[a] ?? [0, 0];
    for (const [px, py] of interior) {
      bytes.push(...svarint(px - vx), ...svarint(py - vy));
      vx = px;
      vy = py;
    }
  }
  return Uint8Array.from(bytes);
}
