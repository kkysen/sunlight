"""Tests of the `SLE1` terrain format: `uv run python -m unittest terrain_test`."""

import unittest

import numpy as np

import terrainformat as tef
import tileformat as tf


class FormatTest(unittest.TestCase):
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


if __name__ == "__main__":
    unittest.main()
