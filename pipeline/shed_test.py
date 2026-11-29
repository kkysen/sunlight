"""Tests of matching a shed's building to the sidewalks it covers: `uv run python -m unittest shed_test`."""

import unittest
import urllib.error
from unittest import mock

import shapely

from shed_build import fetch_json, shed_cover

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


class FetchJsonTest(unittest.TestCase):
    def test_does_not_retry_a_client_error(self) -> None:
        error = urllib.error.HTTPError("http://x", 400, "Bad Request", {}, None)  # type: ignore[arg-type]
        with mock.patch("urllib.request.urlopen", side_effect=error) as urlopen:
            with self.assertRaises(urllib.error.HTTPError):
                fetch_json("http://x", {})
        self.assertEqual(urlopen.call_count, 1)

    def test_raises_when_the_rows_fill_the_limit(self) -> None:
        response = mock.MagicMock()
        response.__enter__.return_value.read.return_value = b'[{"bin": "1"}, {"bin": "2"}]'
        with mock.patch("urllib.request.urlopen", return_value=response):
            self.assertEqual(len(fetch_json("http://x", {"$limit": "3"})), 2)
            with self.assertRaisesRegex(RuntimeError, "cut off"):
                fetch_json("http://x", {"$limit": "2"})

    def test_retries_too_many_requests(self) -> None:
        error = urllib.error.HTTPError("http://x", 429, "Too Many Requests", {}, None)  # type: ignore[arg-type]
        with mock.patch("urllib.request.urlopen", side_effect=error) as urlopen, mock.patch("time.sleep"):
            with self.assertRaises(RuntimeError):
                fetch_json("http://x", {})
        self.assertEqual(urlopen.call_count, 5)


if __name__ == "__main__":
    unittest.main()
