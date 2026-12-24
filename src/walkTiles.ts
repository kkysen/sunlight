import { Reader } from "./tiles";

/**
 * Decoder for the pipeline's `SLW1` walking graph tiles
 * (see `pipeline/WALK.md`, "Tile format (`SLW1`)"),
 * a line-by-line port of `pipeline/walkformat.py`'s `decode_tile`.
 */

const MAGIC = [0x53, 0x4c, 0x57, 0x31];

/** Bits of `kindFlags` below the flags: the edge's kind. */
export const KIND_BITS = 5;

/** The part of `kindFlags` that is the kind. */
export const KIND_MASK = (1 << KIND_BITS) - 1;

/** The kinds the app tells apart, of those in `pipeline/walkformat.py`'s `KINDS`. */
export const WALK_KINDS = { steps: 3, elevator: 18 } as const;

/** Flag bits of `kindFlags` (bit `i` of the flag table is bit `KIND_BITS + i`). */
export const WALK_FLAGS = {
  crossing: 1 << KIND_BITS,
  sidewalk: 1 << (KIND_BITS + 1),
  covered: 1 << (KIND_BITS + 2),
  tunnel: 1 << (KIND_BITS + 3),
  indoor: 1 << (KIND_BITS + 4),
  bridge: 1 << (KIND_BITS + 5),
  area: 1 << (KIND_BITS + 6),
  street: 1 << (KIND_BITS + 7),
} as const;

/** Edges that are in shade whatever the buildings do. */
export const ALWAYS_SHADED = WALK_FLAGS.covered | WALK_FLAGS.tunnel | WALK_FLAGS.indoor;

/**
 * A decoded tile, in flat arrays.
 * Coordinates are tile-local zoom-31 grid units (`X - x * 65536`), possibly negative.
 */
export interface WalkTile {
  z: number;
  x: number;
  y: number;
  nodeX: Int32Array;
  nodeY: Int32Array;
  /** Per edge: its end nodes (`a < b`, indices into the nodes) and `kindFlags`. */
  edgeA: Uint32Array;
  edgeB: Uint32Array;
  kindFlags: Uint16Array;
  /** Edge `e`'s interior vertices are `vertexX/Y[vertexStart[e] .. vertexStart[e + 1]]`. */
  vertexStart: Uint32Array;
  vertexX: Int32Array;
  vertexY: Int32Array;
}

/** Decode an `SLW1` tile. */
export function decodeWalkTile(data: Uint8Array): WalkTile {
  if (data.length < 4 || MAGIC.some((byte, i) => data[i] !== byte)) {
    throw new Error("not an SLW1 tile");
  }
  const r = new Reader(data);
  r.pos = 4;
  const z = r.varint();
  const x = r.varint();
  const y = r.varint();
  const nodeCount = r.varint();
  const nodeX = new Int32Array(nodeCount);
  const nodeY = new Int32Array(nodeCount);
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < nodeCount; i++) {
    cx += r.svarint();
    cy += r.svarint();
    nodeX[i] = cx;
    nodeY[i] = cy;
  }
  const edgeCount = r.varint();
  const edgeA = new Uint32Array(edgeCount);
  const edgeB = new Uint32Array(edgeCount);
  const kindFlags = new Uint16Array(edgeCount);
  const vertexStart = new Uint32Array(edgeCount + 1);
  const vertexX: number[] = [];
  const vertexY: number[] = [];
  let a = 0;
  for (let e = 0; e < edgeCount; e++) {
    a += r.varint();
    const b = a + r.varint();
    if (b >= nodeCount) {
      throw new Error("SLW1 edge refers to a missing node");
    }
    edgeA[e] = a;
    edgeB[e] = b;
    kindFlags[e] = r.varint();
    const n = r.varint();
    let vx = nodeX[a] ?? 0;
    let vy = nodeY[a] ?? 0;
    for (let i = 0; i < n; i++) {
      vx += r.svarint();
      vy += r.svarint();
      vertexX.push(vx);
      vertexY.push(vy);
    }
    vertexStart[e + 1] = vertexX.length;
  }
  if (r.pos !== data.length) {
    throw new Error(`${data.length - r.pos} trailing bytes in SLW1 tile`);
  }
  return {
    z,
    x,
    y,
    nodeX,
    nodeY,
    edgeA,
    edgeB,
    kindFlags,
    vertexStart,
    vertexX: Int32Array.from(vertexX),
    vertexY: Int32Array.from(vertexY),
  };
}
