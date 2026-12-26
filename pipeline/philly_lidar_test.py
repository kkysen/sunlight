"""Tests of Philadelphia's LiDAR and decks: `uv run python -m unittest philly_lidar_test`."""

import tempfile
import unittest
from pathlib import Path

import numpy as np
import shapely

from deck_build import FloatArray, Terrain
from philly_decks import BRIDGE_DECK, deck_heights, osm_width, points_in, surface
from pyproj import Transformer

from philly_lidar import EPSG, LIDAR_EPSG, build, done_path, is_split, joined, parse_row, to_feet


class Level(Terrain):
    """Ground at 0 m everywhere."""

    def __init__(self) -> None:
        pass

    def at(self, points_m: FloatArray) -> FloatArray:
        return np.zeros(len(points_m))


class IndexTest(unittest.TestCase):
    def test_the_lidar_index_reads_both_ways_it_writes_numbers(self) -> None:
        self.assertEqual(parse_row(["a.copc.laz", " 1.5", " 3", " 2", " (np.float64(4.25)"]), ("a.copc.laz", (1.5, 2.0, 3.0, 4.25)))
        self.assertIsNone(parse_row(["Filename", " min_x", " max_x", " min_y", " max_y"]))


class PointsTest(unittest.TestCase):
    def test_the_quick_conversion_to_feet_is_the_exact_one(self) -> None:
        rng = np.random.default_rng(1)
        x, y = 486_000 + rng.uniform(0, 1000, 5000), 4_423_000 + rng.uniform(0, 1000, 5000)
        exact = Transformer.from_crs(LIDAR_EPSG, EPSG, always_xy=True).transform(x, y)
        np.testing.assert_allclose(to_feet(x, y), exact, atol=0.01, rtol=0)

    def test_ranges_that_touch_are_joined(self) -> None:
        self.assertEqual(joined([(0, 5), (5, 9), (12, 20)]), [(0, 9), (12, 20)])


class ResumeTest(unittest.TestCase):
    def test_a_file_split_for_fewer_tiles_is_split_again(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            parts = Path(folder)
            self.assertFalse(is_split(parts, "a", {(1, 2): []}))
            done_path(parts, "a").write_text("1_2\n1_3")
            self.assertTrue(is_split(parts, "a", {(1, 2): []}))
            self.assertFalse(is_split(parts, "a", {(1, 2): [], (2, 2): []}))

    def test_only_the_decks_of_a_tile_can_be_built(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder)
            (out / "decks").mkdir()
            (out / "parts" / "2_3").mkdir(parents=True)
            np.savez(out / "parts" / "2_3" / "a.npz", x=[1.0, 2.0], y=[5.0, 6.0], z=[7.0, 8.0], kind=[2, 17], deck=[True, True])
            self.assertEqual(build(Path("unused"), 2, 3, out, True), 2)
            rows = np.load(out / "decks" / "2_3.npy")
            self.assertEqual(rows.tolist(), [[5001, 7505, 7, 2], [5002, 7506, 8, 17]])


class DeckTest(unittest.TestCase):
    def test_a_surface_is_the_most_common_height(self) -> None:
        z = np.concatenate([np.full(50, 7.1), np.linspace(7.5, 12, 30), np.full(20, 10.0)])
        self.assertAlmostEqual(surface(z), 7.1, delta=0.2)

    def test_finds_the_points_in_a_shape(self) -> None:
        points = np.array([[0.0, 0, 1], [1, 5, 2], [2, 2, 3], [3, 9, 4], [4, 4, 5], [9, 1, 6]])
        triangle = shapely.Polygon([(1, 1), (4, 1), (4, 4)])
        self.assertEqual(points_in(triangle, points)[:, 2].tolist(), [3, 5])

    def test_a_train_does_not_raise_the_track(self) -> None:
        x = np.repeat(np.arange(4, 100, 8.0), 20)
        z = np.full(len(x), 7.0)
        z[(x > 40) & (x < 50)] = 11.0
        heights = deck_heights(np.column_stack([x, np.full(len(x), 4.0), z, np.ones(len(x))]), Level())
        self.assertEqual(len(heights), 12)
        np.testing.assert_allclose(heights[:, 2], 7.0)

    def test_the_labeled_deck_beats_what_is_on_it(self) -> None:
        z = np.concatenate([np.full(30, 9.0), np.full(90, 12.0)])
        kind = np.where(z == 9.0, BRIDGE_DECK, 1)
        heights = deck_heights(np.column_stack([np.full(len(z), 4.0), np.full(len(z), 4.0), z, kind]), Level())
        np.testing.assert_allclose(heights[:, 2], 9.0)

    def test_a_tree_or_a_tower_does_not_raise_a_bridge_on_the_ground(self) -> None:
        x = np.repeat(np.arange(4, 100, 8.0), 60)
        z = np.full(len(x), 1.5)
        tree = np.flatnonzero(x < 10)
        z[tree] = np.linspace(4, 12, len(tree))
        z[np.flatnonzero(x > 90)[:40]] = 80.0
        heights = deck_heights(np.column_stack([x, np.full(len(x), 4.0), z, np.ones(len(x))]), Level())
        np.testing.assert_allclose(heights[1:, 2], 1.5)
        self.assertLess(heights[0, 2], 8)
        self.assertEqual(len(deck_heights(np.zeros((0, 4)), Level())), 0)

    def test_widths(self) -> None:
        self.assertEqual(osm_width({"railway": "subway"}), ("rail", 2.5))
        self.assertEqual(osm_width({"highway": "footway"}), ("foot", 2.0))
        self.assertEqual(osm_width({"highway": "path", "railway": "abandoned"}), ("foot", 2.0))
        kind, half = osm_width({"highway": "motorway", "lanes": "4"})
        self.assertEqual(kind, "road")
        self.assertAlmostEqual(half, 9.4)


if __name__ == "__main__":
    unittest.main()
