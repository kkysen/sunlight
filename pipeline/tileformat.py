"""The `SLB1` building tile format: encoder, decoder, and coordinate helpers.

`pipeline/README.md` documents the format byte for byte;
this module is the reference implementation of that description.
"""

import math
from dataclasses import dataclass

import numpy as np
import numpy.typing as npt

MAGIC = b"SLB1"
TILE_ZOOM = 15
COORD_ZOOM = 31
# Quantized units per tile side: 2 ** (COORD_ZOOM - TILE_ZOOM).
TILE_UNITS = 1 << (COORD_ZOOM - TILE_ZOOM)
WORLD_UNITS = 1 << COORD_ZOOM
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


def encode_tile(tx: int, ty: int, buildings: list[Building]) -> bytes:
    """Encode buildings, already in their final order, as one tile."""
    origin = np.array([tx * TILE_UNITS, ty * TILE_UNITS], dtype=np.int64)
    seq: list[npt.NDArray[np.uint64]] = []

    def header(*values: int) -> None:
        seq.append(np.array(values, dtype=np.uint64))

    header(TILE_ZOOM, tx, ty, len(buildings))
    cursor = np.zeros(2, dtype=np.int64)
    for b in buildings:
        header(b.height_dm, len(b.polygons))
        for polygon in b.polygons:
            header(len(polygon))
            for ring in polygon:
                local = ring - origin
                deltas = np.diff(np.vstack([cursor, local]), axis=0)
                cursor = local[-1]
                header(len(ring))
                seq.append(zigzag(deltas.reshape(-1)))
    return MAGIC + varint_encode(np.concatenate(seq))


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


def decode_tile(data: bytes) -> DecodedTile:
    """Decode a tile, a straightforward port target for the app's decoder."""
    if data[:4] != MAGIC:
        raise ValueError("not an SLB1 tile")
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
