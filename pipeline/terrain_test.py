"""Tests of the `SLE1` terrain format and the built tiles: `uv run python -m unittest terrain_test`.

The ground-truth tests read built tiles from `$SUNLIGHT_TERRAIN_TILES`,
or else `../.scratch/terrain/tiles` (`TERRAIN.md`), and skip when there are none.
"""

import os
import unittest
from pathlib import Path

import numpy as np
import numpy.typing as npt

import terrain_build as tb
import terrain_download as td
import terrain_fixture as tfx
import terrainformat as tef
import tileformat as tf

TILES = Path(os.environ.get("SUNLIGHT_TERRAIN_TILES", Path(__file__).parent / "../.scratch/terrain/tiles"))

# Ground truth: points sampled from the 1 ft source with the ImageServer's `getSamples`, meters above NAVD88.
# Morningside Park's cliff at lat 40.8065 and Riverside Park's slope at lat 40.7990.
GROUND_TRUTH = [
    (40.8065, -73.9591, 40.8),
    (40.8065, -73.9588, 31.4),
    (40.8065, -73.9585, 15.4),
    (40.8065, -73.9573, 8.8),
    (40.7990, -73.9705, 32.6),
    (40.7990, -73.9720, 29.6),
    (40.7990, -73.9735, 19.2),
    (40.7990, -73.9745, 9.0),
    (40.7990, -73.9755, 2.1),
    # A north-south line through the cliff's foot in tile 9652/12308 (row 241 and row 243 of its cells, col 19.3),
    # where 0.5 cell of shift north or south moves the lookup by meters.
    (40.8059811, -73.9591327, 41.44),
    (40.8059161, -73.9591327, 27.36),
]
# Each sample averages a 3.6 m cell, so on the cliff (about 0.5 m of drop per meter)
# it can differ from a 1 ft point by a few decimeters; the worst seen is 0.43 m.
TOLERANCE_M = 0.5
# The steepest drops along the same two lines, from the 2017 bare earth
# (the research behind `plan.md`'s step 4: Morningside drops 25 m within about 50 m, Riverside 8 m in 40 m):
# (lat, west lon, east lon, window in meters, drop in meters).
STEEPEST_DROPS = [
    (40.8065, -73.9591, -73.9573, 50, 25.0),
    (40.7990, -73.9755, -73.9705, 40, 8.0),
]


def lookup(tiles: Path, lon: float, lat: float) -> float:
    """The built tiles' bilinear elevation in meters at a point, which must have data."""
    x, y = tf.lonlat_to_units(np.array([lon]), np.array([lat]))
    tx = int(x[0]) // tf.TILE_UNITS
    ty = int(y[0]) // tf.TILE_UNITS
    tile = tef.decode_tile((tiles / str(tf.TILE_ZOOM) / str(tx) / f"{ty}.bin").read_bytes())
    got = tef.elevation_at(tile, float(x[0]), float(y[0]))
    if got is None:
        raise AssertionError(f"no data at {lat}, {lon}")
    return got


class FormatTest(unittest.TestCase):
    def test_app_fixture_is_current(self) -> None:
        # `src/terrainTiles.test.ts` decodes this file and compares it with the same formula.
        self.assertEqual(tfx.PATH.read_bytes(), tef.encode_tile(tfx.TILE_X, tfx.TILE_Y, tfx.fixture_values()))

    def test_round_trip(self) -> None:
        rng = np.random.default_rng(1)
        x = np.linspace(0, 1, tef.SAMPLES)
        smooth = 300 + 200 * np.add.outer(np.sin(5 * x), np.cos(3 * x)) + rng.integers(-3, 4, (tef.SAMPLES, tef.SAMPLES))
        values = smooth.astype(np.int16)
        values[0, 0] = np.iinfo(np.int16).max
        values[5, 7] = -1500
        decoded = tef.decode_tile(tef.encode_tile(9650, 12309, values))
        self.assertEqual((decoded.z, decoded.x, decoded.y), (15, 9650, 12309))
        np.testing.assert_array_equal(decoded.values, values)

    def test_nodata_round_trips_and_blocks_sampling(self) -> None:
        values = np.full((tef.SAMPLES, tef.SAMPLES), 120, dtype=np.int16)
        values[:, :100] = tef.NODATA
        decoded = tef.decode_tile(tef.encode_tile(1, 2, values))
        np.testing.assert_array_equal(decoded.values, values)
        oy = 2 * tf.TILE_UNITS
        ox = tf.TILE_UNITS
        self.assertIsNone(tef.elevation_at(decoded, ox + 99.5 * tef.CELL_UNITS, oy + 10 * tef.CELL_UNITS))
        self.assertEqual(tef.elevation_at(decoded, ox + 100 * tef.CELL_UNITS, oy + 10.5 * tef.CELL_UNITS), 12.0)
        self.assertEqual(tef.elevation_at(decoded, ox + tf.TILE_UNITS, oy + tf.TILE_UNITS), 12.0)

    def test_tile_bounds_agree_with_lonlat(self) -> None:
        tx, ty = 9652, 12308
        earth = tf.EARTH_CIRCUMFERENCE_M
        radius = earth / (2 * np.pi)

        def to_3857(x: float, y: float) -> tuple[float, float]:
            lon, lat = tf.units_to_lonlat(np.array([x]), np.array([y]))
            return (
                float(lon[0]) / 360 * earth,
                float(radius * np.log(np.tan(np.pi / 4 + np.radians(lat[0]) / 2))),
            )

        pad = tef.CELL_UNITS / 2
        west, south, east, north = tef.tile_bounds_3857(tx, ty, pad)
        # The pad grows the box outward: west and north of the corner, east and south of the far corner.
        want_west, want_north = to_3857(tx * tf.TILE_UNITS - pad, ty * tf.TILE_UNITS - pad)
        want_east, want_south = to_3857((tx + 1) * tf.TILE_UNITS + pad, (ty + 1) * tf.TILE_UNITS + pad)
        self.assertAlmostEqual(west, want_west, delta=1e-3)
        self.assertAlmostEqual(north, want_north, delta=1e-3)
        self.assertAlmostEqual(east, want_east, delta=1e-3)
        self.assertAlmostEqual(south, want_south, delta=1e-3)
        bare_west, _, _, bare_north = tef.tile_bounds_3857(tx, ty)
        self.assertLess(west, bare_west)
        self.assertGreater(north, bare_north)

    def test_rejects_overlong_varint(self) -> None:
        with self.assertRaises(ValueError):
            tef.varint_decode(b"\x80" * 10 + b"\x00", 0)
        self.assertEqual(tef.varint_decode(b"\x80" * 9 + b"\x01", 0)[0], 1 << 63)

    def test_rejects_bad_tiles(self) -> None:
        good = tef.encode_tile(1, 2, np.zeros((tef.SAMPLES, tef.SAMPLES), dtype=np.int16))
        with self.assertRaises(ValueError):
            tef.decode_tile(b"SLT1" + good[4:])
        with self.assertRaises(ValueError):
            tef.decode_tile(good[:-1])
        with self.assertRaises(ValueError):
            tef.decode_tile(good + b"\x00")


class BoxMeanTest(unittest.TestCase):
    def raster(self, values: npt.NDArray[np.float64], valid: npt.NDArray[np.bool_]) -> bytes:
        bits = np.packbits(valid.reshape(-1), bitorder="big").tobytes()
        return values.astype("<f4").tobytes() + bits

    def test_averages_only_valid_pixels(self) -> None:
        side = td.raster_side(2)
        values = np.zeros((side, side))
        valid = np.ones((side, side), dtype=bool)
        # Sample (0, 0): pixels 1.0, 2.0, 3.0, and one invalid.
        values[0:2, 0:2] = [[1.0, 2.0], [3.0, 0.0]]
        valid[1, 1] = False
        # Sample (0, 1): all invalid.
        valid[0:2, 2:4] = False
        # Sample (1, 0): rounds half to even in decimeters.
        values[2:4, 0:2] = 1.25
        data = self.raster(values, valid)
        self.assertEqual(len(data), td.response_bytes(side))
        samples = tb.box_means(*tb.read_raster(data, 2), 2)
        self.assertEqual(samples[0, 0], 20)
        self.assertEqual(samples[0, 1], tef.NODATA)
        self.assertEqual(samples[1, 0], 12)
        self.assertEqual(samples[1, 1], 0)


@unittest.skipUnless((TILES / "manifest.json").exists(), f"no built terrain tiles in {TILES}")
class GroundTruthTest(unittest.TestCase):
    def test_matches_the_source(self) -> None:
        for lat, lon, want in GROUND_TRUTH:
            self.assertAlmostEqual(lookup(TILES, lon, lat), want, delta=TOLERANCE_M, msg=f"{lat}, {lon}")

    def test_steepest_drops(self) -> None:
        # At least the source's drop, less the same tolerance at each end:
        # averaging over cells can only soften a drop, and the source's figures are lower bounds
        # (the Morningside points alone drop 25.4 m in 51 m).
        for lat, west, east, window_m, want in STEEPEST_DROPS:
            lons = np.linspace(west, east, 201)
            x, _ = tf.lonlat_to_units(lons, np.full_like(lons, lat))
            meters = (x - x[0]) * tf.EARTH_CIRCUMFERENCE_M / tf.WORLD_UNITS * np.cos(np.radians(lat))
            heights = np.array([lookup(TILES, float(lon), lat) for lon in lons])
            steepest = max(
                abs(heights[i] - heights[j])
                for i in range(len(lons))
                for j in range(i, int(np.searchsorted(meters, meters[i] + window_m, side="right")))
            )
            self.assertGreaterEqual(steepest, want - 2 * TOLERANCE_M, msg=f"{lat}")


if __name__ == "__main__":
    unittest.main()
