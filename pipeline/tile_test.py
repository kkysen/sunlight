"""Tests of the `SLB2` round trip and its grid: `uv run python -m unittest tile_test`."""

import unittest

import numpy as np

import tileformat as tf

TX, TY = 9650, 12320
ORIGIN = np.array([TX * tf.TILE_UNITS, TY * tf.TILE_UNITS])


def ring(*points: tuple[int, int]) -> tf.IntArray:
    return np.array(points, dtype=np.int64)


def shape(tile: tf.DecodedTile) -> list[tuple[int, list[list[list[list[int]]]]]]:
    return [(b.height_dm, [[r.tolist() for r in polygon] for polygon in b.polygons]) for b in tile.buildings]


class TileTest(unittest.TestCase):
    outer = ring((-500, -40), (70_000, -40), (70_000, 900), (-500, 900))
    hole = ring((0, 0), (100, 0), (100, 100))
    part = ring((4, 4), (8, 4), (8, 8))

    def test_round_trip(self) -> None:
        buildings = [
            tf.Building(3000, [[self.outer + ORIGIN, self.hole + ORIGIN], [self.part + ORIGIN]]),
            tf.Building(1, [[self.part + ORIGIN]]),
        ]
        decoded = tf.decode_tile(tf.encode_tile(TX, TY, buildings))
        self.assertEqual((decoded.z, decoded.x, decoded.y), (15, TX, TY))
        outer, hole, part = (r.tolist() for r in (self.outer, self.hole, self.part))
        self.assertEqual(shape(decoded), [(3000, [[outer, hole], [part]]), (1, [[part]])])
        self.assertEqual(tf.decode_tile(tf.encode_tile(TX, TY, [])).buildings, [])

    def test_bytes(self) -> None:
        data = tf.encode_tile(1, 2, [tf.Building(7, [[self.part + np.array([1, 2]) * tf.TILE_UNITS]])])
        # The header, the height, the polygon, ring, and vertex counts, then the x deltas 1, 1, 0 and y deltas 1, 0, 1.
        self.assertEqual(data, b"SLB2" + bytes([15, 1, 2, 1, 7, 1, 1, 3, 2, 2, 0, 2, 0, 2]))
        with self.assertRaises(ValueError):
            tf.decode_tile(data[:-1])
        with self.assertRaises(ValueError):
            tf.decode_tile(data + b"\0")

    def test_off_the_grid_is_refused(self) -> None:
        with self.assertRaises(ValueError):
            tf.encode_tile(TX, TY, [tf.Building(1, [[self.part + ORIGIN + 1]])])

    def test_quantizing_drops_repeats_and_collapsed_rings(self) -> None:
        q = tf.quantize_ring(ring((1, 1), (0, 0), (99, 1), (101, 103), (-1, 0)))
        assert q is not None
        self.assertEqual(q.tolist(), [[100, 0], [100, 104], [0, 0]])
        self.assertIsNone(tf.quantize_ring(ring((0, 0), (100, 0), (101, 1))))
        # Four vertices, but there and back between two points.
        self.assertIsNone(tf.quantize_ring(ring((0, 0), (100, 0), (1, 1), (99, 0))))

    def test_reads_an_old_tile(self) -> None:
        values = [15, TX, TY, 1, 125, 1, 1, 3, 2, 2, 8, 0, 0, 8]
        data = b"SLB1" + tf.varint_encode(np.array(values, dtype=np.uint64))
        self.assertEqual(shape(tf.decode_tile(data)), [(125, [[[[1, 1], [5, 1], [5, 5]]]])])


class VarintTest(unittest.TestCase):
    def test_round_trip(self) -> None:
        values = np.array([0, 127, 128, 300, 2**31, 2**53], dtype=np.uint64)
        self.assertEqual(tf.varint_decode(tf.varint_encode(values)).tolist(), values.tolist())
        signed = np.array([0, -1, 1, -2, 2**40])
        self.assertEqual(tf.unzigzag(tf.zigzag(signed).astype(np.int64)).tolist(), signed.tolist())


if __name__ == "__main__":
    unittest.main()
