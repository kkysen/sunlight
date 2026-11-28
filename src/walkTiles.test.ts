import { describe, expect, it } from "vitest";
import { encodeWalk, type TestEdge } from "./testWalkTiles";
import { decodeWalkTile, WALK_FLAGS } from "./walkTiles";

describe("decodeWalkTile", () => {
  const nodes: Array<[number, number]> = [[-120, 5], [300, 70000], [65536, -3]];
  const tunnelSidewalk = 0 | WALK_FLAGS.tunnel | WALK_FLAGS.sidewalk;
  const edges: TestEdge[] = [
    [0, 1, tunnelSidewalk, [[-100, 400], [250, 69000]]],
    [0, 2, 5 | WALK_FLAGS.street, []],
    [1, 2, 3, [[1000, 1000]]],
  ];
  const bytes = encodeWalk(9650, 12320, nodes, edges);

  it("decodes nodes, edges, flags, and interior vertices, including negative and overhanging ones", () => {
    const tile = decodeWalkTile(bytes);
    expect([tile.z, tile.x, tile.y]).toEqual([15, 9650, 12320]);
    expect(Array.from(tile.nodeX)).toEqual([-120, 300, 65536]);
    expect(Array.from(tile.nodeY)).toEqual([5, 70000, -3]);
    expect(Array.from(tile.edgeA)).toEqual([0, 0, 1]);
    expect(Array.from(tile.edgeB)).toEqual([1, 2, 2]);
    // `street` is 4096: two varint bytes.
    expect(Array.from(tile.kindFlags)).toEqual([tunnelSidewalk, 5 | 4096, 3]);
    expect(Array.from(tile.vertexStart)).toEqual([0, 2, 2, 3]);
    expect(Array.from(tile.vertexX)).toEqual([-100, 250, 1000]);
    expect(Array.from(tile.vertexY)).toEqual([400, 69000, 1000]);
  });

  it("rejects other formats, truncation, and trailing bytes", () => {
    expect(() => decodeWalkTile(Uint8Array.from([0x53, 0x4c, 0x42, 0x31, 15]))).toThrow(/SLW1/);
    expect(() => decodeWalkTile(bytes.subarray(0, bytes.length - 1))).toThrow(/truncated/);
    expect(() => decodeWalkTile(Uint8Array.from([...bytes, 0]))).toThrow(/trailing/);
  });
});
