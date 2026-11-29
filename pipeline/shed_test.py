"""Tests of matching a shed's building to the sidewalks it covers: `uv run python -m unittest shed_test`."""

import unittest

import shapely

from shed_build import shed_cover

# Plain meters as world units, to keep the numbers readable.
MPU = 1.0


def cover(building: shapely.Polygon, sidewalks: list[shapely.LineString]) -> tuple[shapely.Geometry | None, int]:
    return shed_cover(building, sidewalks, shapely.STRtree(sidewalks), MPU, 5.0)


class ShedCoverTest(unittest.TestCase):
    # A 20 m by 10 m building, x from 0 to 20 and y from 0 to 10.
    building = shapely.box(0, 0, 20, 10)

    def test_covers_only_the_side_facing_a_sidewalk(self) -> None:
        # A sidewalk 3 m out from the wall at y = 0, and one across a 15 m street from it.
        near = shapely.LineString([(-30, -3), (50, -3)])
        far = shapely.LineString([(-30, -18), (50, -18)])
        found, sides = cover(self.building, [near, far])
        assert found is not None
        self.assertEqual(sides, 1)
        # The band along that wall, 20 m by 5 m, and nothing on the building itself.
        self.assertAlmostEqual(found.area, 100.0)
        self.assertEqual(found.bounds, (0.0, -5.0, 20.0, 0.0))
        # The near sidewalk is under it for the wall's 20 m; the far one not at all.
        self.assertAlmostEqual(shapely.intersection(near, found).length, 20.0)
        self.assertEqual(shapely.intersection(far, found).length, 0.0)

    def test_wraps_a_corner_building_with_sidewalks_on_two_sides(self) -> None:
        south = shapely.LineString([(-30, -3), (50, -3)])
        east = shapely.LineString([(23, -30), (23, 40)])
        found, sides = cover(self.building, [south, east])
        assert found is not None
        self.assertEqual(sides, 2)
        self.assertAlmostEqual(found.area, 100.0 + 50.0)

    def test_needs_a_real_stretch_of_sidewalk(self) -> None:
        # Only 2 m of path reaches into the band: a stub to a door, not a sidewalk along the wall.
        stub = shapely.LineString([(10, -3), (10, -10)])
        found, sides = cover(self.building, [stub])
        self.assertIsNone(found)
        self.assertEqual(sides, 0)


if __name__ == "__main__":
    unittest.main()
