"""The `SLT2` street-tree tile format: encoder and reference decoder.

`pipeline/TREES.md` documents the format byte for byte.
It shares the building tiles' scheme, world units, and varints (`tileformat.py`).
"""

from dataclasses import dataclass, replace

import numpy as np

import tileformat as tf

MAGIC = b"SLT2"
OLD_MAGIC = b"SLT1"
# World units per side of the grid cells trunks are stored in: 23 cm in NYC.
# Trunks are only known to within a meter or so.
GRID_UNITS = 16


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


def quantize(tree: Tree) -> Tree:
    """Move a tree to the middle of its cell of the tiles' grid, which is always in the same tile."""
    half = GRID_UNITS // 2
    return replace(tree, x=tree.x // GRID_UNITS * GRID_UNITS + half, y=tree.y // GRID_UNITS * GRID_UNITS + half)


def encode_tile(tx: int, ty: int, trees: list[Tree]) -> bytes:
    """Encode trees, already in their final order, as one tile; it stores the grid cell each trunk is in."""
    origin = np.array([tx * tf.TILE_UNITS, ty * tf.TILE_UNITS], dtype=np.int64)
    cells = (np.array([(t.x, t.y) for t in trees], dtype=np.int64).reshape(-1, 2) - origin) // GRID_UNITS
    sizes = [
        *(t.radius_dm for t in trees),
        *(t.base_dm for t in trees),
        *(t.crown_dm for t in trees),
        *(int(t.evergreen) for t in trees),
    ]
    return MAGIC + tf.varint_encode(
        np.concatenate(
            [
                np.array([tf.TILE_ZOOM, tx, ty, len(trees)], dtype=np.uint64),
                tf.deltas(cells[:, 0]),
                tf.deltas(cells[:, 1]),
                np.array(sizes, dtype=np.uint64),
            ]
        )
    )


@dataclass
class DecodedTile:
    z: int
    x: int
    y: int
    # Tree positions are tile-local here.
    trees: list[Tree]


def decode_tile(data: bytes) -> DecodedTile:
    """Decode a tile, the reference for the app's decoder (`src/treeTiles.ts`)."""
    if data[:4] == OLD_MAGIC:
        return decode_old_tile(data)
    if data[:4] != MAGIC:
        raise ValueError("not an SLT2 tile")
    columns = tf.Columns(data[4:])
    z, x, y, count = (int(v) for v in columns.take(4))
    xs, ys = (np.cumsum(tf.unzigzag(columns.take(count))) * GRID_UNITS + GRID_UNITS // 2 for _ in range(2))
    radii, bases, crowns, kinds = (columns.take(count) for _ in range(4))
    columns.finish()
    if np.any(kinds > 1):
        raise ValueError(f"unknown tree kind {kinds.max()}")
    rows = zip(*(column.tolist() for column in (xs, ys, radii, bases, crowns, kinds)), strict=True)
    return DecodedTile(z, x, y, [Tree(tree_x, tree_y, r, b, c, kind == 1) for tree_x, tree_y, r, b, c, kind in rows])


def decode_old_tile(data: bytes) -> DecodedTile:
    """Decode an `SLT1` tile, from builds before `SLT2`: each tree's values together, on the grid itself."""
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
