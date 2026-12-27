"""Tests of the LiDAR from NOAA, and the decks made from it: `uv run python -m unittest copc_lidar_test`."""

import io
import tempfile
import unittest
from pathlib import Path

import numpy as np
import shapely
from laspy.copc import Bounds, OctreeNode

from deck_build import BRIDGE_DECK, FloatArray, Terrain, deck_heights, points_in, surface
from city_decks import osm_width
from pyproj import Transformer

from copc_lidar import BATCH, LAYERS, LIDAR_EPSG, batches, blank, build, done_path, has_all, is_split, is_there, outside_woods, parse_row, shape_path, to_feet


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
        exact = Transformer.from_crs(LIDAR_EPSG, 2272, always_xy=True).transform(x, y)
        np.testing.assert_allclose(to_feet(x, y, 2272), exact, atol=0.01, rtol=0)


class WoodsTest(unittest.TestCase):
    def test_only_closed_woods_are_left_out(self) -> None:
        def node(west: float) -> OctreeNode:
            result = OctreeNode()
            result.bounds = Bounds(np.array([west, 0.0, 0.0]), np.array([west + 40.0, 40.0, 40.0]))
            return result

        woods, street = node(0.0), node(40.0)
        x, y = (axis.reshape(-1) for axis in np.meshgrid(np.arange(1.0, 40, 2), np.arange(1.0, 40, 2)))
        x, y = np.concatenate([x, 41 + x[x < 20]]), np.concatenate([y, y[x < 20]])
        self.assertEqual(outside_woods([woods, street], x, y), [street])


class BatchTest(unittest.TestCase):
    def test_every_part_is_in_one_batch(self) -> None:
        nodes = [OctreeNode() for _ in range(5)]
        for node, count in zip(nodes, (BATCH // 2, BATCH // 2, 3 * BATCH, 1, BATCH), strict=True):
            node.point_count = count
        found = list(batches(nodes))
        self.assertEqual([node for batch in found for node in batch], nodes)
        self.assertEqual([len(batch) for batch in found], [2, 1, 2])
        self.assertEqual(list(batches([])), [])


class HoleTest(unittest.TestCase):
    def test_a_part_that_came_with_the_header_is_not_taken_for_a_whole_one(self) -> None:
        near, far = OctreeNode(), OctreeNode()
        near.offset, far.offset = 10, 100
        file = io.BytesIO(bytes(200))
        for node in (near, far):
            file.seek(node.offset + 30)
            file.write(LAYERS.pack(5, *[1] * 9))
        self.assertTrue(is_there(file, near, 30))
        blank(file, [near], 30)
        self.assertFalse(is_there(file, near, 30))
        self.assertTrue(is_there(file, far, 30))


class ResumeTest(unittest.TestCase):
    def test_a_file_split_for_fewer_tiles_is_split_again(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            parts = Path(folder)
            self.assertFalse(is_split(parts, "a", {(1, 2): []}))
            done_path(parts, "a").write_text("1_2\n1_3")
            self.assertTrue(is_split(parts, "a", {(1, 2): []}))
            self.assertFalse(is_split(parts, "a", {(1, 2): [], (2, 2): []}))

    def test_a_file_downloaded_for_less_is_downloaded_again(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            copy = Path(folder) / "a.laz"
            here, around = shapely.box(0, 0, 10, 10), shapely.box(0, 0, 20, 10)
            shape_path(copy).write_bytes(shapely.to_wkb(here))
            self.assertFalse(has_all(copy, here))
            copy.touch()
            self.assertTrue(has_all(copy, here))
            self.assertFalse(has_all(copy, around))
            shape_path(copy).unlink()
            self.assertFalse(has_all(copy, here))

    def test_only_the_decks_of_a_tile_can_be_built(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder)
            (out / "decks").mkdir()
            (out / "parts" / "2_3").mkdir(parents=True)
            np.savez(out / "parts" / "2_3" / "a.npz", x=[1.0, 2.0], y=[5.0, 6.0], z=[7.0, 8.0], kind=[2, 17], deck=[True, True])
            self.assertEqual(build(None, 2272, 2, 3, out, True), 2)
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
        np.testing.assert_allclose(heights[:, 2], 1.5)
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
