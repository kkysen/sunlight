"""Tests of the areas that open once a visitor is inside, `closed_build.py`: `uv run python -m unittest closed_test`."""

import unittest
from collections.abc import Sequence

import numpy as np
import shapely

import closed_build as cb
import tileformat as tf

LON = -77.0365
LAT = 38.8990
X0, Y0 = (float(v[0]) for v in tf.lonlat_to_units(np.array([LON]), np.array([LAT])))
UNIT_M = tf.meters_per_unit(LAT)
FOOTWAY = 7


def units(*points: tuple[float, float]) -> np.ndarray:
    """Points in meters east and south of the origin, as world units."""
    return np.array(points) / UNIT_M + [X0, Y0]


def lonlat(*points: tuple[float, float]) -> np.ndarray:
    xy = units(*points)
    return np.column_stack(tf.units_to_lonlat(xy[:, 0], xy[:, 1]))


def decode(deltas: list[int]) -> np.ndarray:
    return np.cumsum(np.array(deltas).reshape(-1, 2), axis=0) / 1e5


def inside(area: cb.ClosedArea, x: float, y: float) -> bool:
    shape = shapely.union_all([shapely.Polygon(decode(rings[0]), [decode(ring) for ring in rings[1:]]) for rings in area["inside"]])
    return bool(shapely.contains_xy(shape, *lonlat((x, y))[0]))


# A street along y = 0.
STREET = np.array([shapely.LineString(units((-200, 0), (200, 0)))], dtype=object)


def build(
    ways: Sequence[tuple[list[int], Sequence[tuple[float, float]]]],
    open_nodes: set[int],
    gates: set[int],
    outlines: Sequence[tuple[float, float, float, float]] = (),
) -> list[cb.ClosedArea]:
    pieces = [piece for refs, points in ways for piece in cb.split_at(refs, lonlat(*points), open_nodes | gates, FOOTWAY)]
    return cb.closed_areas(cb.ClosedWays(pieces, [shapely.Polygon(lonlat(*shapely.box(*box).exterior.coords)) for box in outlines], open_nodes, gates), STREET, UNIT_M)


class ClosedFlagsTest(unittest.TestCase):
    def test_only_what_would_be_walked_if_it_were_open(self) -> None:
        self.assertEqual(cb.closed_flags({"highway": "footway", "access": "private"}), cb.classify({"highway": "footway"})[0])
        self.assertIsNotNone(cb.closed_flags({"highway": "service", "access": "no"}))
        self.assertIsNotNone(cb.closed_flags({"highway": "path", "foot": "no"}))
        for tags in (
            {"highway": "footway"},
            {"highway": "footway", "access": "private", "foot": "yes"},
            {"highway": "trunk", "foot": "no"},
            {"highway": "secondary", "foot": "no"},
            {"highway": "cycleway", "foot": "no"},
            {"highway": "footway", "access": "private", "tunnel": "yes"},
            {"highway": "motorway", "access": "no"},
        ):
            self.assertIsNone(cb.closed_flags(tags), tags)


class ClosedAreasTest(unittest.TestCase):
    def test_an_area_is_away_from_open_paths(self) -> None:
        (area,) = build([([1, 2], [(0, 0), (0, 120)])], {1}, set())
        self.assertTrue(inside(area, 5, 60))
        self.assertFalse(inside(area, 0, 12))
        self.assertFalse(inside(area, 25, 60))
        np.testing.assert_allclose(decode(area["joins"]), lonlat((0, 0)), atol=1e-5)
        lengths = [np.hypot(*np.diff(decode(path[1:]), axis=0).T).sum() * 111_320 for path in area["paths"]]
        self.assertEqual([path[0] for path in area["paths"]], [FOOTWAY] * 3)
        self.assertLess(max(lengths), 53)

    def test_ways_that_meet_open_together_but_not_across_a_street_or_a_gate(self) -> None:
        crossing = [([2, 1, 3], [(0, -120), (0, 0), (0, 120)])]
        self.assertEqual(len(build(crossing, {1}, set())), 2)
        past = [([1, 2], [(0, 0), (0, 120)]), ([2, 3], [(0, 120), (0, 280)])]
        self.assertEqual(len(build(past, {1}, set())), 1)
        gated = build(past, {1}, {2})
        self.assertEqual(len(gated), 2)
        # The far one is only joined to the near one, and starts where that ends.
        near, far = sorted(gated, key=lambda area: -len(area["joins"]))
        self.assertEqual(far["joins"], [])
        self.assertIsNone(near["through"])
        self.assertIs(gated[far["through"] or 0], near)
        ends = {tuple(decode(path[1:])[i]) for path in near["paths"] for i in (0, -1)}
        self.assertTrue(ends & {tuple(decode(path[1:])[i]) for path in far["paths"] for i in (0, -1)})
        # By the gate, a visitor could be on either side.
        self.assertFalse(inside(near, 0, 120) or inside(far, 0, 120))

    def test_a_small_way_out_opens_with_what_it_leads_to(self) -> None:
        far, stub = build([([1, 2], [(0, 0), (0, 40)]), ([2, 3], [(0, 40), (0, 280)])], {1}, {2})
        self.assertEqual((far["joins"], far["through"]), ([], 1))
        self.assertEqual((stub["inside"], stub["through"]), ([], None))
        self.assertNotEqual(stub["joins"], [])
        both = cb.join_files([{"format": cb.FORMAT, "areas": [far, stub]}] * 2)
        self.assertEqual([area["through"] for area in both["areas"]], [1, None, 3, None])

    def test_an_outline_is_ground_on_its_paths_side_of_a_street(self) -> None:
        north, south = sorted(
            build([([1, 2], [(0, 0), (0, -120)]), ([3, 4], [(50, 0), (50, 120)])], {1, 3}, set(), [(-100, -150, 100, 150)]),
            key=lambda area: inside(area, 0, 60),
        )
        self.assertTrue(inside(north, -60, -60) and inside(south, -60, 60))
        self.assertFalse(inside(north, -60, 60) or inside(south, -60, -60) or inside(north, 60, 0) or inside(south, 60, 0))

    def test_what_nothing_leads_to_or_is_short_is_left_out(self) -> None:
        self.assertEqual(build([([1, 2], [(0, 50), (0, 200)])], set(), set()), [])
        self.assertEqual(build([([1, 2], [(0, 0), (0, 90)])], {1}, set()), [])

    def test_a_path_too_short_to_store_is_left_out(self) -> None:
        (area,) = build([([1, 2], [(0, 0), (0, 120)]), ([2, 3], [(0, 120), (0, 120)]), ([2, 4], [(0, 120), (60, 120)])], {1}, set())
        self.assertTrue(all(np.ptp(decode(path[1:]), axis=0).any() for path in area["paths"]))


if __name__ == "__main__":
    unittest.main()
