"""The `SLW1` walking graph tile format: encoder and decoder.

`pipeline/WALK.md` documents the format byte for byte;
this module is the reference implementation of that description.
It shares the tile scheme, the zoom-31 coordinate grid, and the varint conventions
of the `SLB1` building tiles in `tileformat.py`.
"""

from dataclasses import dataclass

import numpy as np
import numpy.typing as npt

import tileformat as tf

MAGIC = b"SLW1"

# Edge kinds, stored in the low 5 bits of `kindFlags`; the index is the stored value.
# `*_link` roads count as their base class.
KINDS = [
    "footway",
    "path",
    "pedestrian",
    "steps",
    "living_street",
    "residential",
    "service",
    "unclassified",
    "tertiary",
    "secondary",
    "primary",
    "trunk",
    "motorway",
    "road",
    "track",
    "corridor",
    "cycleway",
    "bridleway",
    "elevator",
]
KIND_BITS = 5

# Edge flags, stored above the kind bits; bit `i` here is bit `KIND_BITS + i` of `kindFlags`.
FLAGS = [
    "crossing",  # a street crossing (`footway=crossing` and the like)
    "sidewalk",  # a separately mapped sidewalk (`footway=sidewalk`)
    "covered",  # `covered=*` other than `no`: arcades, colonnades, sidewalk sheds
    "tunnel",  # `tunnel=*` other than `no`, including `building_passage`
    "indoor",  # `indoor=*` other than `no`, or `highway=corridor`
    "bridge",  # `bridge=*` other than `no`
    "area",  # the outline of a pedestrian area (`area=yes`), not a line
    "street",  # a road's centerline, shared with traffic or standing in for unmapped sidewalks
]
FLAG_BIT = {name: 1 << (KIND_BITS + i) for i, name in enumerate(FLAGS)}


@dataclass
class Edge:
    a: int  # index of its first node in the tile's node list
    b: int  # index of its last node, always greater than `a`
    kind_flags: int
    # Interior vertices only, tile-local integer coordinates, shape (n, 2), n >= 0.
    # The full polyline is node `a`, these vertices, then node `b`.
    interior: tf.IntArray


@dataclass
class WalkTile:
    z: int
    x: int
    y: int
    # Tile-local integer coordinates of the nodes, shape (n, 2).
    nodes: tf.IntArray
    edges: list[Edge]


def encode_tile(tile: WalkTile) -> bytes:
    """Encode a tile whose nodes and edges are already in their final order."""
    seq: list[npt.NDArray[np.uint64]] = []

    def put(*values: int) -> None:
        seq.append(np.array(values, dtype=np.uint64))

    put(tf.TILE_ZOOM, tile.x, tile.y, len(tile.nodes))
    if len(tile.nodes):
        deltas = np.diff(np.vstack([np.zeros((1, 2), dtype=np.int64), tile.nodes]), axis=0)
        seq.append(tf.zigzag(deltas.reshape(-1)))
    put(len(tile.edges))
    prev_a = 0
    for e in tile.edges:
        if e.b <= e.a or e.a < prev_a:
            raise ValueError("edges must be sorted by `a` with `a < b`")
        put(e.a - prev_a, e.b - e.a, e.kind_flags, len(e.interior))
        prev_a = e.a
        if len(e.interior):
            deltas = np.diff(np.vstack([tile.nodes[e.a], e.interior]), axis=0)
            seq.append(tf.zigzag(deltas.reshape(-1)))
    return MAGIC + tf.varint_encode(np.concatenate(seq))


def decode_tile(data: bytes) -> WalkTile:
    """Decode a tile, a straightforward port target for the app's decoder."""
    if data[:4] != MAGIC:
        raise ValueError("not an SLW1 tile")
    r = tf.Reader(data)
    r.pos = 4
    z = r.varint()
    x = r.varint()
    y = r.varint()
    node_count = r.varint()
    nodes = np.empty((node_count, 2), dtype=np.int64)
    cx = 0
    cy = 0
    for i in range(node_count):
        cx += r.svarint()
        cy += r.svarint()
        nodes[i] = (cx, cy)
    edges: list[Edge] = []
    a = 0
    for _ in range(r.varint()):
        a += r.varint()
        b = a + r.varint()
        kind_flags = r.varint()
        n = r.varint()
        interior = np.empty((n, 2), dtype=np.int64)
        vx = int(nodes[a, 0])
        vy = int(nodes[a, 1])
        for i in range(n):
            vx += r.svarint()
            vy += r.svarint()
            interior[i] = (vx, vy)
        edges.append(Edge(a, b, kind_flags, interior))
    if r.pos != len(data):
        raise ValueError(f"{len(data) - r.pos} trailing bytes")
    return WalkTile(z, x, y, nodes, edges)
