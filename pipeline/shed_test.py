"""Tests of matching a shed's building to the sidewalks it covers: `uv run python -m unittest shed_test`."""

import json
import tempfile
from pathlib import Path
import unittest
import urllib.error
from unittest import mock

import shapely

import tileformat as tf
from shed_build import (
    MIN_BINS,
    MIN_SHEDS,
    active_shed_bins,
    fetch_json,
    read_max_overhang_m,
    require_plausible,
    served_sheds,
    shed_cover,
    tiles_around,
)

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
        # The two bands, and the 5 m by 5 m corner between them, which no single side's band reaches.
        self.assertAlmostEqual(found.area, 100.0 + 50.0 + 25.0)
        self.assertTrue(found.contains(shapely.Point(24, -4)))

    def test_wraps_a_corner_where_the_ring_starts(self) -> None:
        # The west and south sides are the last and first of the ring.
        south = shapely.LineString([(-30, -3), (50, -3)])
        west = shapely.LineString([(-3, -30), (-3, 40)])
        found, sides = cover(self.building, [south, west])
        assert found is not None
        self.assertEqual(sides, 2)
        self.assertAlmostEqual(found.area, 175.0)
        self.assertTrue(found.contains(shapely.Point(-4, -4)))

    def test_goes_all_the_way_round_a_building_with_sidewalks_on_every_side(self) -> None:
        around = [
            shapely.LineString([(-30, -3), (50, -3)]),
            shapely.LineString([(23, -30), (23, 40)]),
            shapely.LineString([(-30, 13), (50, 13)]),
            shapely.LineString([(-3, -30), (-3, 40)]),
        ]
        found, sides = cover(self.building, around)
        assert found is not None
        self.assertEqual(sides, 4)
        self.assertAlmostEqual(found.area, 30.0 * 20.0 - 200.0)

    def test_ignores_a_path_running_into_the_wall(self) -> None:
        # 5 m of path inside the band, but straight at the wall, to a side door.
        door = shapely.LineString([(10, -5), (10, 0)])
        found, sides = cover(self.building, [door])
        self.assertIsNone(found)
        self.assertEqual(sides, 0)
        # The same length slightly off parallel (about 20 degrees) counts.
        slanted = shapely.LineString([(0, -4), (4.7, -2.3)])
        found, sides = cover(self.building, [slanted])
        self.assertEqual(sides, 1)

    def test_needs_a_real_stretch_of_sidewalk(self) -> None:
        # Only 2 m of path along the wall: too short to be a sidewalk.
        short = shapely.LineString([(5, -3), (7, -3)])
        found, sides = cover(self.building, [short])
        self.assertIsNone(found)
        self.assertEqual(sides, 0)
        # Just over the minimum counts.
        long_enough = shapely.LineString([(5, -3), (8.5, -3)])
        found, sides = cover(self.building, [long_enough])
        self.assertIsNotNone(found)
        self.assertEqual(sides, 1)


class ServedShedsTest(unittest.TestCase):
    def test_points_are_deltas_across_rings_and_polygons(self) -> None:
        outer = [(-73.98, 40.75), (-73.9799, 40.75), (-73.9799, 40.7501)]
        hole = [(-73.979901, 40.750001), (-73.979902, 40.750001), (-73.979902, 40.750002)]
        self.assertEqual(
            served_sheds([[outer, hole], [outer]], "2026-12-26T00:00:00Z"),
            {
                "format": "sheds-2",
                "source": {"fetched": "2026-12-26T00:00:00Z"},
                "polygons": [
                    [[-73_980_000, 40_750_000, 100, 0, 0, 100], [-1, -99, -1, 0, 0, 1]],
                    [[-98, -2, 100, 0, 0, 100]],
                ],
            },
        )


class WalkTilesTest(unittest.TestCase):
    def test_reads_tiles_an_overhanging_edge_may_be_stored_in(self) -> None:
        # A building 15 m inside tile (3, 4); an edge 20 m over the border is stored in tile (2, 4).
        mpu = tf.meters_per_unit(40.7)
        x = 3 * tf.TILE_UNITS + 15 / mpu
        y = 4 * tf.TILE_UNITS + tf.TILE_UNITS / 2
        bounds = (x, y, x + 10 / mpu, y + 10 / mpu)
        pad = (5.0 + 25.0 + 1.0) / mpu
        self.assertIn((2, 4), tiles_around(bounds, pad))
        self.assertNotIn((2, 4), tiles_around(bounds, 10 / mpu))

    def test_max_overhang_comes_from_the_manifest(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "manifest.json").write_text(json.dumps({"maxOverhangM": 25}))
            self.assertEqual(read_max_overhang_m(Path(d)), 25.0)

    def test_missing_manifest_fails(self) -> None:
        with tempfile.TemporaryDirectory() as d, self.assertRaises(SystemExit):
            read_max_overhang_m(Path(d))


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
        with mock.patch("urllib.request.urlopen", side_effect=error) as urlopen, mock.patch("time.sleep") as sleep:
            with self.assertRaises(RuntimeError):
                fetch_json("http://x", {})
        self.assertEqual(urlopen.call_count, 5)
        self.assertEqual(sleep.call_count, 4)

    def test_waits_the_retry_after_seconds(self) -> None:
        error = urllib.error.HTTPError("http://x", 429, "Too Many Requests", {"Retry-After": "42"}, None)  # type: ignore[arg-type]
        with mock.patch("urllib.request.urlopen", side_effect=error), mock.patch("time.sleep") as sleep:
            with self.assertRaises(RuntimeError):
                fetch_json("http://x", {})
        self.assertEqual(sleep.call_args_list[0], mock.call(42))


class PlausibleTest(unittest.TestCase):
    def test_a_small_permit_result_raises(self) -> None:
        rows = [{"bin": str(1000001 + i)} for i in range(MIN_BINS - 1)]
        with mock.patch("shed_build.fetch_json", return_value=rows):
            with self.assertRaisesRegex(RuntimeError, "BINs"):
                active_shed_bins("2026-11-28")
        with mock.patch("shed_build.fetch_json", return_value=[*rows, {"bin": "1999999"}]):
            self.assertEqual(len(active_shed_bins("2026-11-28")), MIN_BINS)

    def test_too_few_sheds_raises(self) -> None:
        with self.assertRaisesRegex(RuntimeError, "sheds"):
            require_plausible(MIN_SHEDS - 1, MIN_SHEDS, "sheds over a sidewalk")
        require_plausible(MIN_SHEDS, MIN_SHEDS, "sheds over a sidewalk")


if __name__ == "__main__":
    unittest.main()
