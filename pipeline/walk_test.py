"""Tests of the corner links in `walk_build.py`: `uv run python -m unittest walk_test`."""

import itertools
import unittest

import numpy as np

import shapely
from scipy.sparse import csr_array
from scipy.sparse.csgraph import dijkstra

import nyc_curbs
import tileformat as tf
import walk_build as wb
import walk_lawns as wl
import walk_sidewalks as ws
import walkformat as wf

LON = -73.8467
LAT = 40.6906
X0, Y0 = (float(v[0]) for v in tf.lonlat_to_units(np.array([LON]), np.array([LAT])))
UNIT_M = tf.meters_per_unit(LAT)
SIDEWALK = {"highway": "footway", "footway": "sidewalk"}
CROSSING = {"highway": "footway", "footway": "crossing"}
STEPS = {"highway": "steps"}
STREET = {"highway": "residential"}
SEPARATE = {"highway": "residential", "sidewalk": "separate"}

ids = itertools.count(1)


def way(tags: dict[str, str], *points: tuple[float, float] | int) -> wb.Way:
    """A way through points given as (east, north) meters from the test origin, or as a shared node's ID.

    A tuple point gets a fresh OSM node ID; an int refers to `NODE_AT`.
    """
    refs: list[int] = []
    xy: list[tuple[float, float]] = []
    for p in points:
        if isinstance(p, int):
            refs.append(p)
            p = NODE_AT[p]
        else:
            refs.append(1_000_000 + next(ids))
        xy.append((X0 + p[0] / UNIT_M, Y0 - p[1] / UNIT_M))
    kind_flags, _ = wb.classify(tags)
    return wb.Way(next(ids), kind_flags, np.array(refs, dtype=np.int64), np.array(xy, dtype=np.float64))


# Shared OSM nodes: four sidewalk corners 7 m from two centerlines, and the ends of a long way round.
NODE_AT: dict[int, tuple[float, float]] = {
    1: (7.0, 7.0),
    2: (-7.0, 7.0),
    3: (-7.0, -7.0),
    4: (7.0, -7.0),
    11: (100.0, 7.0),
    12: (-100.0, 7.0),
    13: (-100.0, -7.0),
    14: (100.0, -7.0),
    21: (7.0, 100.0),
    22: (-7.0, 100.0),
    23: (-7.0, -100.0),
    24: (7.0, -100.0),
    31: (-25.0, 7.0),
    32: (25.0, 7.0),
    33: (-25.0, -7.0),
    34: (25.0, -7.0),
    41: (100.0, 7.0),
    42: (100.0, -7.0),
    100: (0.0, 0.0),
}


def corners() -> list[wb.Way]:
    """Sidewalks around the four corners of an intersection at the origin, with no crosswalks,
    joined into one piece by crossings 100 m away down every street."""
    return [
        way(SIDEWALK, 21, 1, 11),
        way(SIDEWALK, 22, 2, 12),
        way(SIDEWALK, 13, 3, 23),
        way(SIDEWALK, 14, 4, 24),
        way(CROSSING, 21, 22),
        way(CROSSING, 12, 13),
        way(CROSSING, 23, 24),
        way(CROSSING, 14, 11),
    ]


def links(g: wb.Graph) -> list[tuple[np.ndarray, np.ndarray]]:
    """The corner links, as their end points in meters from the origin."""

    def m(n: int) -> np.ndarray:
        return np.round((g.nodes[n] - [X0, Y0]) * [UNIT_M, -UNIT_M], 1)

    return [(m(a), m(b)) for a, b, w in zip(g.a, g.b, g.way_ids) if w == wb.CORNER_LINK_WAY]


ORIGIN = np.array([[X0, Y0]])


class CornerLinkTest(unittest.TestCase):
    def test_links_each_corner_to_the_ones_across_the_street(self) -> None:
        g = wb.build_graph(corners(), 1000.0)
        stats = wb.add_corner_links(g, ORIGIN)
        found = links(g)
        # Once three sides are linked, the fourth is 42 m round by them for 14 m across,
        # under 2 times plus 20 m.
        self.assertEqual(stats.links, 3)
        self.assertEqual(len(found), 3)
        for a, b in found:
            # Across one street, not diagonally across the intersection.
            self.assertAlmostEqual(float(np.hypot(*(a - b))), 14.0, delta=0.1)
        for a, b, kf in zip(g.a, g.b, g.kind_flags):
            if kf == wb.CORNER_LINK_FLAGS:
                self.assertTrue(kf & wf.FLAG_BIT["crossing"])
                self.assertEqual(wf.KINDS[kf & ((1 << wf.KIND_BITS) - 1)], "footway")

    def test_a_mapped_crosswalk_needs_no_link(self) -> None:
        g = wb.build_graph([*corners(), way(CROSSING, 1, 2)], 1000.0)
        wb.add_corner_links(g, ORIGIN)
        found = links(g)
        self.assertEqual(len(found), 2)
        self.assertFalse(any({tuple(a), tuple(b)} == {(7.0, 7.0), (-7.0, 7.0)} for a, b in found))

    def test_splits_a_sidewalk_that_runs_past_the_corner(self) -> None:
        ways = [
            way(SIDEWALK, 21, 24),
            way(SIDEWALK, 22, 23),
            way(CROSSING, 21, 22),
            way(CROSSING, 23, 24),
        ]
        g = wb.build_graph(ways, 1000.0)
        edges_before = len(g.a)
        stats = wb.add_corner_links(g, ORIGIN)
        self.assertEqual(stats.split_edges, 2)
        self.assertEqual(len(g.a), edges_before + 2 + 1)
        ((a, b),) = links(g)
        self.assertEqual(sorted([tuple(a), tuple(b)]), [(-7.0, 0.0), (7.0, 0.0)])
        # Each sidewalk is now two edges of its way.
        self.assertEqual(g.way_ids.count(ways[0].id), 2)
        self.assertEqual(g.way_ids.count(ways[1].id), 2)

    def test_measures_between_points_on_one_edge_along_the_edge(self) -> None:
        # Two 50 m sidewalks 14 m apart, joined only by a long way round at one end.
        # The intersections at x = -5 and 5 each link their sidewalks only if the first link
        # does not already give a walk of 10 + 14 + 10 m, under 2 times 14 plus 20 m.
        ways = [
            way(SIDEWALK, 31, 32),
            way(SIDEWALK, 33, 34),
            way(SIDEWALK, 32, 41, 42, 34),
        ]
        g = wb.build_graph(ways, 1000.0)
        centers = np.array([[X0 - 5.0 / UNIT_M, Y0], [X0 + 5.0 / UNIT_M, Y0]])
        stats = wb.add_corner_links(g, centers)
        self.assertEqual(stats.links, 1)
        self.assertEqual(len(links(g)), 1)

    def test_does_not_link_across_a_path(self) -> None:
        ways = [
            way(SIDEWALK, 21, 24),
            way(SIDEWALK, 22, 23),
            way(CROSSING, 21, 22),
            way(CROSSING, 23, 24),
            way(STEPS, (0.0, -5.0), (0.0, 5.0)),
        ]
        g = wb.build_graph(ways, 1000.0)
        stats = wb.add_corner_links(g, ORIGIN)
        self.assertEqual(stats.links, 0)
        self.assertEqual(stats.rejected_crossing, 1)

    def test_skips_a_link_longer_than_the_longest_edge(self) -> None:
        g = wb.build_graph(corners(), 1000.0)
        self.assertEqual(wb.add_corner_links(g, ORIGIN, 10.0).links, 0)
        g = wb.build_graph(corners(), 1000.0)
        self.assertEqual(wb.add_corner_links(g, ORIGIN, 20.0).links, 3)

    def test_does_not_link_two_streets(self) -> None:
        ways = [
            way(STREET, (0.0, 100.0), (0.0, 5.0)),
            way(STREET, (0.0, -100.0), (0.0, -5.0)),
        ]
        g = wb.build_graph(ways, 1000.0)
        self.assertEqual(wb.add_corner_links(g, ORIGIN).links, 0)

    def test_leaves_well_connected_corners_alone(self) -> None:
        # Without the far crossings, but with a crosswalk on every side.
        ways = [
            way(SIDEWALK, 21, 1, 11),
            way(SIDEWALK, 22, 2, 12),
            way(SIDEWALK, 13, 3, 23),
            way(SIDEWALK, 14, 4, 24),
            way(CROSSING, 1, 2),
            way(CROSSING, 2, 3),
            way(CROSSING, 3, 4),
            way(CROSSING, 4, 1),
        ]
        g = wb.build_graph(ways, 1000.0)
        self.assertEqual(wb.add_corner_links(g, ORIGIN).links, 0)


class DroppedIntersectionTest(unittest.TestCase):
    def test_finds_intersections_that_lost_a_street(self) -> None:
        through = way(STREET, (-100.0, 0.0), 100, (100.0, 0.0))
        separate = way(SEPARATE, 100, (0.0, 100.0))
        bend = way(STREET, (100.0, 0.0), (100.0, 100.0))  # 2 arms where it meets `through`
        g = wb.build_graph([through, bend], 1000.0)
        before = wb.street_degree(g)
        centers = wb.dropped_intersections(g, before, [through, bend], [separate])
        np.testing.assert_allclose(centers, ORIGIN, atol=1.0)

    def test_ignores_intersections_that_kept_every_street(self) -> None:
        through = way(STREET, (-100.0, 0.0), 100, (100.0, 0.0))
        side = way(STREET, 100, (0.0, 100.0))
        g = wb.build_graph([through, side], 1000.0)
        before = wb.street_degree(g)
        self.assertEqual(len(wb.dropped_intersections(g, before, [through, side], [])), 0)

    def test_counts_edges_dropped_by_drop_doubled_streets(self) -> None:
        through = way(STREET, (-100.0, 0.0), 100, (100.0, 0.0))
        side = way(STREET, 100, (0.0, 100.0))
        g = wb.build_graph([through, side], 1000.0)
        before = wb.street_degree(g)
        # Drop the side street's edge, as `drop_doubled_streets` would.
        keep = [i for i, w in enumerate(g.way_ids) if w != side.id]
        g.a = [g.a[i] for i in keep]
        g.b = [g.b[i] for i in keep]
        g.kind_flags = [g.kind_flags[i] for i in keep]
        g.way_ids = [g.way_ids[i] for i in keep]
        g.interior = [g.interior[i] for i in keep]
        centers = wb.dropped_intersections(g, before, [through, side], [])
        np.testing.assert_allclose(centers, ORIGIN, atol=1.0)


def block(west: float, south: float, east: float, north: float) -> shapely.Polygon:
    return shapely.box(X0 + west / UNIT_M, Y0 - north / UNIT_M, X0 + east / UNIT_M, Y0 - south / UNIT_M)


def pieces(g: wb.Graph) -> set[int]:
    joined = wb.UnionFind(len(g.nodes))
    for a, b in zip(g.a, g.b):
        joined.union(a, b)
    return {joined.find(a) for a in g.a}


class CurbSidewalkTest(unittest.TestCase):
    """Two streets 10 m wide crossing at the origin, with a block at each corner."""

    BLOCKS = [block(x, y, x + 90, y + 90) for x in (-95.0, 5.0) for y in (-95.0, 5.0)]
    EAST = ((-95.0, 0.0), 100, (95.0, 0.0))
    NORTH = ((0.0, -95.0), 100, (0.0, 95.0))

    def flagged(self, g: wb.Graph, flag: str) -> list[int]:
        return [i for i, k in enumerate(g.kind_flags) if k & wf.FLAG_BIT[flag]]

    def meters(self, g: wb.Graph, i: int) -> np.ndarray:
        return (g.nodes[[g.a[i], g.b[i]]] - [X0, Y0]) * UNIT_M

    def test_both_sides_take_the_street_s_place(self) -> None:
        g = wb.build_graph([way(STREET, *self.EAST), way(STREET, *self.NORTH)], 50.0)
        # Around each block's corner, about 90 m each way.
        self.assertAlmostEqual(wb.add_sidewalks(g, self.BLOCKS, LAT, 50.0), 8 * 88, delta=60)
        for i in self.flagged(g, "sidewalk"):
            self.assertAlmostEqual(float(np.abs(self.meters(g, i)).min()), 5 + ws.INSET_M, delta=0.3)
        self.assertEqual(sorted(wb.doubled_streets(g)), self.flagged(g, "street"))

    def test_a_mapped_sidewalk_is_not_made_twice(self) -> None:
        mapped = way(SIDEWALK, (7.0, 7.0), (95.0, 7.0))
        g = wb.build_graph([way(STREET, (6.0, 0.0), (95.0, 0.0)), mapped], 50.0)
        wb.add_sidewalks(g, self.BLOCKS, LAT, 50.0)
        made = [i for i, w in enumerate(g.way_ids) if w == ws.SIDEWALK_WAY]
        self.assertTrue(made)
        for i in made:
            # World units grow southward.
            self.assertGreater(float(self.meters(g, i)[:, 1].min()), 0)

    def test_a_sidewalk_is_linked_to_the_mapped_one_it_stops_beside(self) -> None:
        street = way(STREET, (6.0, 0.0), (95.0, 0.0))
        g = wb.build_graph([street, way(SIDEWALK, (50.0, 9.0), (95.0, 9.0))], 50.0)
        wb.add_sidewalks(g, [block(5, 5, 95, 95)], LAT, 50.0)
        self.assertEqual(len(wb.loose_ends(g)), 2)
        self.assertEqual(len(pieces(g)), 3)
        wb.add_corner_links(g, wb.loose_ends(g))
        self.assertEqual(len(pieces(g)), 1)

    def test_only_where_the_city_surveyed_one(self) -> None:
        g = wb.build_graph([way(STREET, *self.EAST), way(STREET, *self.NORTH)], 50.0)
        # The north side of the street east of the crossing.
        strip = block(5, 5, 95, 8)
        self.assertAlmostEqual(wb.add_sidewalks(g, self.BLOCKS, LAT, 50.0, [strip]), 88, delta=10)
        for i in self.flagged(g, "sidewalk"):
            self.assertGreater(float(self.meters(g, i)[:, 0].min()), 0)
            self.assertLess(float(self.meters(g, i)[:, 1].max()), 0)

    def test_the_land_between_roads_is_the_blocks(self) -> None:
        # A ring road, in two parts with a sliver between them.
        halves = [shapely.box(0, 0, 100, 100).difference(shapely.box(10, 10, 90, 90)).intersection(half)
                  for half in (shapely.box(0, 0, 50, 100), shapely.box(50.2, 0, 100, 100))]
        inside, outside = sorted(nyc_curbs.blocks(np.array(halves, dtype=object)), key=lambda shape: shape.area)
        self.assertAlmostEqual(inside.area, 6400, delta=10)
        self.assertGreater(outside.area, 100_000)

    def test_a_median_has_no_sidewalk(self) -> None:
        g = wb.build_graph([way(STREET, *self.EAST)], 50.0)
        self.assertEqual(wb.add_sidewalks(g, [block(-95, 5, 95, 13)], LAT, 50.0), 0)

    def test_an_alley_joins_the_sidewalk_it_crosses(self) -> None:
        alley = way({"highway": "service"}, (50.0, 0.0), (50.0, 60.0))
        g = wb.build_graph([way(STREET, *self.EAST), alley], 50.0)
        wb.add_sidewalks(g, self.BLOCKS, LAT, 50.0)
        self.assertEqual(wb.join_sidewalks(g), 1)
        met = [n for n in range(len(g.nodes)) if (np.array(g.a + g.b) == n).sum() == 4]
        self.assertEqual(len(met), 1)
        np.testing.assert_allclose((g.nodes[met[0]] - [X0, Y0]) * UNIT_M, [50.0, -(5 + ws.INSET_M)], atol=0.3)


class LawnTest(unittest.TestCase):
    """A lawn 100 m by 60 m, with a path 5 m outside each side."""

    LAWN = shapely.box(X0, Y0, X0 + 100 / UNIT_M, Y0 + 60 / UNIT_M)

    def build(self, *blocks: shapely.Geometry) -> tuple[wb.Graph, list[tuple[int, int]]]:
        g = wb.build_graph([way({"highway": "footway"}, (-5, 5), (105, 5), (105, -65), (-5, -65), (-5, 5))], 50.0)
        # `way` counts north, and world units go south.
        clear = wl.CLEAR_M / UNIT_M
        wb.add_lawns(g, list(wl.walkable([self.LAWN], list(blocks), clear)), list(blocks))
        return g, [(a, b) for a, b, w in zip(g.a, g.b, g.way_ids) if w == wl.LAWN_WAY]

    def shortest_m(self, g: wb.Graph, start: tuple[float, float], end: tuple[float, float]) -> float:
        def nearest(x: float, y: float) -> int:
            return int(np.argmin(np.hypot(*(g.nodes - [X0 + x / UNIT_M, Y0 + y / UNIT_M]).T)))

        size = len(g.nodes)
        _, _, lengths = wb.edge_geometry(g)
        links = csr_array((lengths, (g.a, g.b)), shape=(size, size))
        return float(dijkstra(links, directed=False, indices=nearest(*start))[nearest(*end)])

    def test_a_walk_goes_nearly_straight_across(self) -> None:
        g, lawn = self.build()
        self.assertGreater(len(lawn), 50)
        # Around it is 38% longer than straight. Stepping onto the lawn and off it is at right angles to the path.
        self.assertLess(self.shortest_m(g, (-5, -5), (105, 65)), 1.15 * np.hypot(110, 70))

    def test_every_side_joins_the_path(self) -> None:
        g, _ = self.build()
        for start, end in (((50, -5), (50, 65)), ((-5, 30), (105, 30))):
            self.assertLess(self.shortest_m(g, start, end), 1.25 * np.hypot(end[0] - start[0], end[1] - start[1]))

    def test_nothing_goes_through_a_fence(self) -> None:
        fence = shapely.LineString([(X0 + 50 / UNIT_M, Y0 - 1 / UNIT_M), (X0 + 50 / UNIT_M, Y0 + 61 / UNIT_M)])
        g, lawn = self.build(fence)
        self.assertGreater(len(lawn), 20)
        self.assertFalse(any(shapely.LineString(g.nodes[[a, b]]).intersects(fence) for a, b in lawn))

    def test_only_checked_lawns(self) -> None:
        west, south, east, north = -77.0379, 38.8953, -77.0350, 38.8990
        white_house = shapely.box(west, south, east, north)
        self.assertFalse(any(shapely.box(*box).intersects(white_house) for box in wl.LAWNS["dc"].values()))


class ClassifyTest(unittest.TestCase):
    def test_a_trunk_with_separate_sidewalks_and_no_foot_tag_is_dropped_as_separate(self) -> None:
        tags = {"highway": "trunk", "sidewalk": "separate"}
        self.assertEqual(wb.classify(tags), (-1, wb.SEPARATE_SIDEWALKS))

    def test_a_road_with_foot_use_sidepath_is_dropped_as_separate(self) -> None:
        tags = {"highway": "secondary", "foot": "use_sidepath"}
        self.assertEqual(wb.classify(tags), (-1, wb.SEPARATE_SIDEWALKS))

    def test_a_path_with_foot_use_sidepath_is_dropped_by_its_tag(self) -> None:
        self.assertEqual(wb.classify({"highway": "cycleway", "foot": "use_sidepath"}), (-1, "foot=use_sidepath"))

    def test_foot_no_still_wins_over_separate_sidewalks(self) -> None:
        tags = {"highway": "residential", "sidewalk": "separate", "foot": "no"}
        self.assertEqual(wb.classify(tags), (-1, "foot=no"))


if __name__ == "__main__":
    unittest.main()
