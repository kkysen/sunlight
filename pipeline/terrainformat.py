"""The `SLE1` terrain tile format: grid, encoder, reference decoder, and sampling.

`pipeline/TERRAIN.md` documents the format byte for byte and the reasons for each choice.
It shares the building tiles' scheme, grid, and varints (`tileformat.py`).

Each zoom-15 tile holds `SAMPLES` x `SAMPLES` elevations on the corners of `CELLS` x `CELLS` cells,
row 0 on the tile's north edge and column 0 on its west edge,
so a tile's last row and column repeat its neighbors' first.
Sample (row, col) sits at world units
(`x * TILE_UNITS + col * CELL_UNITS`, `y * TILE_UNITS + row * CELL_UNITS`).
"""

from dataclasses import dataclass

import numpy as np
import numpy.typing as npt

import tileformat as tf

MAGIC = b"SLE1"
CELLS = 256
SAMPLES = CELLS + 1
# World units (zoom 31) per cell: 256, about 3.6 m at NYC's latitude.
CELL_UNITS = tf.TILE_UNITS // CELLS
# Elevations are decimeters above NAVD88; this one marks a sample with no data.
NODATA = -32768

# A uint64 needs at most 10 LEB128 bytes; a longer varint would shift past 63 bits.
MAX_VARINT_BYTES = 10

ElevationArray = npt.NDArray[np.int16]


def tile_bounds_3857(tx: int, ty: int, pad_units: float = 0.0) -> tuple[float, float, float, float]:
    """The tile's (xmin, ymin, xmax, ymax) in EPSG:3857 meters, grown by `pad_units` world units per side."""
    scale = tf.EARTH_CIRCUMFERENCE_M / tf.WORLD_UNITS
    half = tf.EARTH_CIRCUMFERENCE_M / 2
    west = (tx * tf.TILE_UNITS - pad_units) * scale - half
    east = ((tx + 1) * tf.TILE_UNITS + pad_units) * scale - half
    north = half - (ty * tf.TILE_UNITS - pad_units) * scale
    south = half - ((ty + 1) * tf.TILE_UNITS + pad_units) * scale
    return west, south, east, north


def _residuals(values: ElevationArray) -> npt.NDArray[np.int64]:
    """The planar predictor's residuals: each value minus (left + up - up-left), with zeros outside."""
    v = np.pad(values.astype(np.int64), ((1, 0), (1, 0)))
    return v[1:, 1:] - v[1:, :-1] - v[:-1, 1:] + v[:-1, :-1]


def encode_tile(tx: int, ty: int, values: ElevationArray) -> bytes:
    """Encode a `SAMPLES` x `SAMPLES` array of decimeters (`NODATA` for none) as one tile."""
    if values.shape != (SAMPLES, SAMPLES) or values.dtype != np.int16:
        raise ValueError(f"expected int16 {SAMPLES}x{SAMPLES}, got {values.dtype} {values.shape}")
    header = np.array([tf.TILE_ZOOM, tx, ty, SAMPLES], dtype=np.uint64)
    body = tf.zigzag(_residuals(values).reshape(-1))
    return MAGIC + tf.varint_encode(np.concatenate([header, body]))


def varint_decode(data: bytes, pos: int) -> npt.NDArray[np.uint64]:
    """Decode every LEB128 varint from `pos` to the end, vectorized."""
    b = np.frombuffer(data, dtype=np.uint8, offset=pos).astype(np.uint64)
    if len(b) and b[-1] >= 0x80:
        raise ValueError("truncated varint")
    ends = np.flatnonzero(b < 0x80)
    starts = np.concatenate([[0], ends[:-1] + 1])
    if len(ends) and (ends - starts).max() >= MAX_VARINT_BYTES:
        raise ValueError(f"varint longer than {MAX_VARINT_BYTES} bytes")
    # Each byte's position within its varint, from the start of the varint it belongs to.
    owner = np.repeat(np.arange(len(ends)), ends - starts + 1)
    shift = (np.arange(len(b)) - starts[owner]).astype(np.uint64) * np.uint64(7)
    out = np.zeros(len(ends), dtype=np.uint64)
    np.add.at(out, owner, (b & np.uint64(0x7F)) << shift)
    return out


@dataclass
class DecodedTile:
    z: int
    x: int
    y: int
    # `SAMPLES` x `SAMPLES` decimeters above NAVD88, `NODATA` where there are none.
    values: ElevationArray


def decode_tile(data: bytes) -> DecodedTile:
    """Decode a tile, the reference for the app's decoder."""
    if data[:4] != MAGIC:
        raise ValueError("not an SLE1 tile")
    r = tf.Reader(data)
    r.pos = 4
    z = r.varint()
    x = r.varint()
    y = r.varint()
    n = r.varint()
    u = varint_decode(data, r.pos).astype(np.int64)
    if len(u) != n * n:
        raise ValueError(f"expected {n * n} samples, got {len(u)}")
    residuals = ((u >> 1) ^ -(u & 1)).reshape(n, n)
    # Undo the planar predictor: the residuals are the values' mixed second difference.
    values = np.cumsum(np.cumsum(residuals, axis=0), axis=1)
    if values.min() < NODATA or values.max() > np.iinfo(np.int16).max:
        raise ValueError("elevation out of range")
    return DecodedTile(z, x, y, values.astype(np.int16))


def elevation_at(tile: DecodedTile, x_units: float, y_units: float) -> float | None:
    """Bilinear elevation in meters at a world-unit point inside the tile, or `None` near no data."""
    col = (x_units - tile.x * tf.TILE_UNITS) / CELL_UNITS
    row = (y_units - tile.y * tf.TILE_UNITS) / CELL_UNITS
    if not (0 <= col <= CELLS and 0 <= row <= CELLS):
        raise ValueError("point outside the tile")
    c0 = min(int(col), CELLS - 1)
    r0 = min(int(row), CELLS - 1)
    fc = col - c0
    fr = row - r0
    corners = tile.values[r0 : r0 + 2, c0 : c0 + 2].astype(np.float64)
    if (corners == NODATA).any():
        return None
    top = corners[0, 0] * (1 - fc) + corners[0, 1] * fc
    bottom = corners[1, 0] * (1 - fc) + corners[1, 1] * fc
    return float(top * (1 - fr) + bottom * fr) / 10
