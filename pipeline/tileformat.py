"""The `SLB2` building tile format: encoder, decoder, and coordinate helpers.

`pipeline/README.md` documents the format byte for byte;
this module is the reference implementation of that description.
"""

import math
from dataclasses import dataclass

import numpy as np
import numpy.typing as npt

MAGIC = b"SLB2"
OLD_MAGIC = b"SLB1"
TILE_ZOOM = 15
COORD_ZOOM = 31
# Quantized units per tile side: 2 ** (COORD_ZOOM - TILE_ZOOM).
TILE_UNITS = 1 << (COORD_ZOOM - TILE_ZOOM)
WORLD_UNITS = 1 << COORD_ZOOM
# World units per step of the grid building vertices are stored on: 5.7 cm in NYC.
GRID_UNITS = 4
# Web Mercator (EPSG:3857) world width in meters at the equator.
EARTH_CIRCUMFERENCE_M = 2 * math.pi * 6378137.0

IntArray = npt.NDArray[np.int64]
FloatArray = npt.NDArray[np.float64]


def lonlat_to_units(lon: FloatArray, lat: FloatArray) -> tuple[FloatArray, FloatArray]:
    """Project lon/lat degrees to unrounded world units at `COORD_ZOOM` (x east, y south)."""
    x = (lon + 180.0) / 360.0 * WORLD_UNITS
    phi = np.radians(lat)
    y = (1.0 - np.log(np.tan(phi) + 1.0 / np.cos(phi)) / math.pi) / 2.0 * WORLD_UNITS
    return x, y


def units_to_lonlat(x: FloatArray, y: FloatArray) -> tuple[FloatArray, FloatArray]:
    """Invert `lonlat_to_units`."""
    lon = x / WORLD_UNITS * 360.0 - 180.0
    lat = np.degrees(np.arctan(np.sinh(math.pi * (1.0 - 2.0 * y / WORLD_UNITS))))
    return lon, lat


def meters_per_unit(lat: float) -> float:
    """Ground meters per world unit at a latitude (Web Mercator scale)."""
    return EARTH_CIRCUMFERENCE_M * math.cos(math.radians(lat)) / WORLD_UNITS


# A ring is an (n, 2) array of world-unit integer coordinates, not closed
# (the first vertex is not repeated at the end).
# A polygon is its exterior ring followed by its holes.
Ring = IntArray
Polygon = list[Ring]


@dataclass
class Building:
    height_dm: int
    polygons: list[Polygon]


def varint_encode(values: npt.NDArray[np.uint64]) -> bytes:
    """Encode unsigned integers as LEB128 varints, vectorized."""
    u = values.astype(np.uint64)
    nbytes = np.ones(len(u), dtype=np.int64)
    for k in range(1, 10):
        nbytes += u >= np.uint64(1) << np.uint64(7 * k)
    out = np.zeros(int(nbytes.sum()), dtype=np.uint8)
    starts = np.cumsum(nbytes) - nbytes
    for k in range(int(nbytes.max(initial=1))):
        mask = nbytes > k
        chunk = (u[mask] >> np.uint64(7 * k)) & np.uint64(0x7F)
        more = (nbytes[mask] > k + 1).astype(np.uint64) << np.uint64(7)
        out[starts[mask] + k] = (chunk | more).astype(np.uint8)
    return out.tobytes()


def zigzag(values: IntArray) -> npt.NDArray[np.uint64]:
    v = values.astype(np.int64)
    return ((v << 1) ^ (v >> 63)).astype(np.uint64)


def varint_decode(data: bytes) -> IntArray:
    """Decode a whole run of LEB128 varints (each under 2^63), vectorized."""
    b = np.frombuffer(data, dtype=np.uint8)
    if len(b) == 0:
        return np.zeros(0, dtype=np.int64)
    if b[-1] >= 0x80:
        raise ValueError("truncated varint")
    starts = np.concatenate([[0], np.flatnonzero(b[:-1] < 0x80) + 1])
    lengths = np.diff(starts, append=len(b))
    if lengths.max() > 9:
        raise ValueError("varint too long")
    place = np.arange(len(b)) - np.repeat(starts, lengths)
    return np.add.reduceat((b & 0x7F).astype(np.int64) << (7 * place), starts)


def unzigzag(values: IntArray) -> IntArray:
    return (values >> 1) ^ -(values & 1)


def quantize_ring(points: IntArray | FloatArray) -> IntArray | None:
    """Round an unclosed ring's points to multiples of `GRID_UNITS`, without repeated vertices; None if degenerate."""
    q = np.rint(points / GRID_UNITS).astype(np.int64) * GRID_UNITS
    q = q[np.any(q != np.roll(q, 1, axis=0), axis=1)]
    return q if len(q) >= 3 and len(np.unique(q, axis=0)) >= 3 else None


def deltas(values: IntArray) -> npt.NDArray[np.uint64]:
    """A column of positions as zigzagged differences, the first from 0."""
    return zigzag(np.diff(values, prepend=0))


def encode_tile(tx: int, ty: int, buildings: list[Building]) -> bytes:
    """Encode buildings, already in their final order and on the `GRID_UNITS` grid, as one tile."""
    polygons = [polygon for b in buildings for polygon in b.polygons]
    rings = [ring for polygon in polygons for ring in polygon]
    counts = [
        TILE_ZOOM,
        tx,
        ty,
        len(buildings),
        *(b.height_dm for b in buildings),
        *(len(b.polygons) for b in buildings),
        *(len(polygon) for polygon in polygons),
        *(len(ring) for ring in rings),
    ]
    origin = np.array([tx * TILE_UNITS, ty * TILE_UNITS], dtype=np.int64)
    points = np.vstack(rings) - origin if rings else np.zeros((0, 2), dtype=np.int64)
    if np.any(points % GRID_UNITS):
        raise ValueError("a vertex is off the grid")
    points //= GRID_UNITS
    return MAGIC + varint_encode(np.concatenate([np.array(counts, dtype=np.uint64), deltas(points[:, 0]), deltas(points[:, 1])]))


class Reader:
    def __init__(self, data: bytes) -> None:
        self.data = data
        self.pos = 0

    def varint(self) -> int:
        result = 0
        shift = 0
        while True:
            byte = self.data[self.pos]
            self.pos += 1
            result |= (byte & 0x7F) << shift
            if byte < 0x80:
                return result
            shift += 7

    def svarint(self) -> int:
        u = self.varint()
        return (u >> 1) ^ -(u & 1)


@dataclass
class DecodedTile:
    z: int
    x: int
    y: int
    # Rings hold tile-local integer coordinates.
    buildings: list[Building]


class Columns:
    """Takes a tile's varints a column at a time."""

    def __init__(self, data: bytes) -> None:
        self.values = varint_decode(data)
        self.pos = 0

    def take(self, count: int) -> IntArray:
        column = self.values[self.pos : self.pos + count]
        if len(column) != count:
            raise ValueError("truncated tile")
        self.pos += count
        return column

    def finish(self) -> None:
        if self.pos != len(self.values):
            raise ValueError(f"{len(self.values) - self.pos} trailing values")


def decode_tile(data: bytes) -> DecodedTile:
    """Decode a tile, the reference for the app's decoder (`src/tiles.ts`)."""
    if data[:4] == OLD_MAGIC:
        return decode_old_tile(data)
    if data[:4] != MAGIC:
        raise ValueError("not an SLB2 tile")
    columns = Columns(data[4:])
    z, x, y, count = (int(v) for v in columns.take(4))
    heights = columns.take(count)
    polygon_counts = columns.take(count)
    ring_counts = columns.take(int(polygon_counts.sum()))
    vertex_counts = columns.take(int(ring_counts.sum()))
    vertices = int(vertex_counts.sum())
    xs = np.cumsum(unzigzag(columns.take(vertices)))
    ys = np.cumsum(unzigzag(columns.take(vertices)))
    columns.finish()
    rings = iter(np.split(np.column_stack([xs, ys]) * GRID_UNITS, np.cumsum(vertex_counts)[:-1]))
    polygons = iter([[next(rings) for _ in range(n)] for n in ring_counts])
    buildings = [
        Building(int(height), [next(polygons) for _ in range(n)]) for height, n in zip(heights, polygon_counts, strict=True)
    ]
    return DecodedTile(z, x, y, buildings)


def decode_old_tile(data: bytes) -> DecodedTile:
    """Decode an `SLB1` tile, from builds before `SLB2`: every value in place, on the grid itself.

    For each building, its height and polygon count, for each polygon, its ring count,
    and for each ring, its vertex count, then each vertex's x and y deltas.
    """
    r = Reader(data)
    r.pos = 4
    z = r.varint()
    x = r.varint()
    y = r.varint()
    count = r.varint()
    cx = 0
    cy = 0
    buildings: list[Building] = []
    for _ in range(count):
        height_dm = r.varint()
        polygons: list[Polygon] = []
        for _ in range(r.varint()):
            rings: Polygon = []
            for _ in range(r.varint()):
                n = r.varint()
                coords = np.empty((n, 2), dtype=np.int64)
                for i in range(n):
                    cx += r.svarint()
                    cy += r.svarint()
                    coords[i] = (cx, cy)
                rings.append(coords)
            polygons.append(rings)
        buildings.append(Building(height_dm, polygons))
    if r.pos != len(data):
        raise ValueError(f"{len(data) - r.pos} trailing bytes")
    return DecodedTile(z, x, y, buildings)
