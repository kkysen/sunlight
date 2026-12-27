"""Tests of bridges' walkways and what's over them: `uv run python -m unittest bridge_structure_test`."""

import tempfile
import unittest
from pathlib import Path

import numpy as np
import shapely

import tileformat as tf
import walkformat as wf
from bridge_structure import FloatArray, Walkway, beams, direction, find_walkway, lowest_surface, read_walkways


def sheet(x0: float, x1: float, y0: float, y1: float, z: float) -> FloatArray:
    """Returns every quarter meter on a level surface."""
    x, y = (grid.ravel() for grid in np.meshgrid(np.arange(x0, x1, 0.25), np.arange(y0, y1, 0.25)))
    return np.column_stack([x, y, np.full(len(x), z), np.ones(len(x))])


class ReadWalkwaysTest(unittest.TestCase):
    def test_only_walkways_on_bridges_are_read_where_they_are(self) -> None:
        bridge = wf.FLAG_BIT["bridge"]
        footway, steps, street = (wf.KINDS.index(kind) for kind in ("footway", "steps", "residential"))
        nodes = np.array([[100, 200], [300, 200], [300, 900], [500, 900], [700, 900]])
        flags = [footway | bridge, steps | bridge, footway, street | bridge]
        none = np.zeros((0, 2), dtype=np.int64)
        tile = wf.WalkTile(tf.TILE_ZOOM, 9650, 12320, nodes, [wf.Edge(i, i + 1, flag, none) for i, flag in enumerate(flags)])
        with tempfile.TemporaryDirectory() as name:
            path = Path(name) / "9650" / "12320.bin"
            path.parent.mkdir()
            path.write_bytes(wf.encode_tile(tile))
            [line] = read_walkways(Path(name), lambda degrees: degrees)
        x, y = tf.lonlat_to_units(*shapely.get_coordinates(line).T)
        self.assertEqual(np.round(x - 9650 * tf.TILE_UNITS).tolist(), [100, 300])
        self.assertEqual(np.round(y - 12320 * tf.TILE_UNITS).tolist(), [200, 200])


class WalkwayTest(unittest.TestCase):
    line = np.array([shapely.LineString([(0, 0), (100, 0)])], dtype=object)

    def test_it_is_the_lowest_full_surface_not_the_deck_over_it(self) -> None:
        returns = np.concatenate([sheet(0, 100, -2, 2, 42.2), sheet(0, 100, -2, 6, 47.0)])
        walkway = find_walkway(self.line, returns, lambda at: np.full(len(at), 45.0))
        assert walkway is not None
        self.assertEqual(np.unique(walkway.points[:, 2]).tolist(), [42.2])

    def test_a_few_returns_under_it_are_not_a_surface(self) -> None:
        self.assertEqual(lowest_surface(np.concatenate([np.full(5, 40.0), np.full(60, 42.1)])), 42.1)

    def test_there_is_none_where_the_lidar_saw_nothing_near_its_height(self) -> None:
        for returns in (np.zeros((0, 4)), sheet(0, 100, -2, 2, 5.0)):
            self.assertIsNone(find_walkway(self.line, returns, lambda at: np.full(len(at), 45.0)))

    def test_its_strips_are_apart(self) -> None:
        x = np.arange(0, 100, 1.0)
        strips = Walkway(np.column_stack([x, np.zeros(100), 20 + 0.03 * x])).strips(0.5)
        self.assertEqual([height for height, _ in strips], [20, 20.5, 21, 21.5, 22, 22.5, 23])
        joined = shapely.union_all([shape for _, shape in strips])
        self.assertAlmostEqual(sum(shape.area for _, shape in strips), joined.area, places=6)
        self.assertGreater(joined.area, 250)


class BeamsTest(unittest.TestCase):
    walkway = Walkway(np.array([[x, 0.0, 20.0] for x in range(0, 100, 2)]))

    def test_a_higher_deck_is_one_block_in_the_air(self) -> None:
        returns = np.concatenate([sheet(0, 100, -2, 2, 20.0), sheet(20, 60, 4, 10, 26.3)])
        [(bottom, top, shape)] = beams(returns, self.walkway, np.array([1.0, 0.0]))
        self.assertEqual((bottom, top), (26, 28))
        self.assertEqual(shape.bounds, (20, 4, 60, 10))

    def test_a_tower_has_a_foot_of_its_own_for_walkways_that_climb_past_it(self) -> None:
        returns = np.concatenate([sheet(20, 24, 4, 6, z) for z in np.arange(24, 44, 0.25)])
        found = [(bottom, top) for bottom, top, _ in beams(returns, self.walkway, np.array([1.0, 0.0]))]
        self.assertEqual(found, [(24, 28), (28, 44)])

    def test_what_is_under_a_head_or_alone_or_far_is_left_out(self) -> None:
        returns = np.concatenate([sheet(0, 100, 2, 3, 21.5), np.array([[50.0, 5, 40, 7]]), sheet(0, 100, 70, 80, 30.0)])
        self.assertEqual(beams(returns, self.walkway, np.array([1.0, 0.0])), [])

    def test_blocks_are_put_back_where_the_bridge_is_when_it_runs_at_an_angle(self) -> None:
        along = np.array([0.6, 0.8])
        across = np.array([-0.8, 0.6])
        flat = sheet(20, 60, 4, 10, 26.3)
        returns = np.column_stack([flat[:, :1] * along + flat[:, 1:2] * across, flat[:, 2:]])
        walkway = Walkway(np.array([[*(x * along), 20.0] for x in range(0, 100, 2)]))
        middle = 40 * along + 7 * across
        [(_, _, shape)] = beams(returns, walkway, along)
        self.assertAlmostEqual(shape.area, 240, delta=60)
        self.assertLess(shape.centroid.distance(shapely.Point(middle)), 1.5)

    def test_the_direction_is_the_longer_side(self) -> None:
        along = direction(shapely.LineString([(0, 0), (60, 80)]).buffer(5))
        self.assertAlmostEqual(abs(float(along @ [0.6, 0.8])), 1.0, places=6)


if __name__ == "__main__":
    unittest.main()
