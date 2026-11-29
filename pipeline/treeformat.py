"""The `SLT1` street-tree tile format: encoder and reference decoder.

`pipeline/TREES.md` documents the format byte for byte.
It shares the building tiles' scheme, grid, and varints (`tileformat.py`).
"""

from dataclasses import dataclass

import numpy as np

import tileformat as tf

MAGIC = b"SLT1"


@dataclass
class Tree:
    # World-grid position of the trunk (zoom-31 units, x east, y south).
    x: int
    y: int
    radius_dm: int
    base_dm: int
    # Crown's vertical extent, from its base to the treetop.
    crown_dm: int
    evergreen: bool


def encode_tile(tx: int, ty: int, trees: list[Tree]) -> bytes:
    """Encode trees, already in their final order, as one tile."""
    values: list[int] = [tf.TILE_ZOOM, tx, ty, len(trees)]
    cursor_x = tx * tf.TILE_UNITS
    cursor_y = ty * tf.TILE_UNITS
    for t in trees:
        dx = t.x - cursor_x
        dy = t.y - cursor_y
        cursor_x, cursor_y = t.x, t.y
        values += [
            int(tf.zigzag(np.array([dx]))[0]),
            int(tf.zigzag(np.array([dy]))[0]),
            t.radius_dm,
            t.base_dm,
            t.crown_dm,
            int(t.evergreen),
        ]
    return MAGIC + tf.varint_encode(np.array(values, dtype=np.uint64))


@dataclass
class DecodedTile:
    z: int
    x: int
    y: int
    # Tree positions are tile-local here.
    trees: list[Tree]


def decode_tile(data: bytes) -> DecodedTile:
    """Decode a tile, the reference for the app's decoder (`src/treeTiles.ts`)."""
    if data[:4] != MAGIC:
        raise ValueError("not an SLT1 tile")
    r = tf.Reader(data)
    r.pos = 4
    z = r.varint()
    x = r.varint()
    y = r.varint()
    count = r.varint()
    cx = 0
    cy = 0
    trees: list[Tree] = []
    for _ in range(count):
        cx += r.svarint()
        cy += r.svarint()
        radius_dm = r.varint()
        base_dm = r.varint()
        crown_dm = r.varint()
        kind = r.varint()
        if kind > 1:
            raise ValueError(f"unknown tree kind {kind}")
        trees.append(Tree(cx, cy, radius_dm, base_dm, crown_dm, kind == 1))
    if r.pos != len(data):
        raise ValueError(f"{len(data) - r.pos} trailing bytes")
    return DecodedTile(z, x, y, trees)
