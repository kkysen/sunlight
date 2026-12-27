"""Tests of merging subway lines: `uv run python -m unittest subway_test`."""

import unittest

from pyproj import Transformer
from shapely.geometry import LineString, Point, box

from subway_build import Coordinates, Edge, Element, add_line, area_name, area_of, color_of, line_features, name_stops, near, resample

BLUE = color_of("A")
ORANGE = color_of("F")
GREEN = color_of("4")


def line(*points: tuple[float, float]) -> Coordinates:
    return resample(LineString(points))


def network(*lines: tuple[Coordinates, str]) -> list[Edge]:
    edges: list[Edge] = []
    for points, color in lines:
        edges = add_line(edges, points, color)
    return edges


class AreaTest(unittest.TestCase):
    def test_names_leave_out_the_side(self) -> None:
        self.assertEqual(area_name("Upper West Side (Central)", "Manhattan"), "Upper West Side, Manhattan")
        self.assertEqual(area_name("Sunset Park (East)-Borough Park (West)", "Brooklyn"), "Sunset Park-Borough Park, Brooklyn")

    def test_a_station_is_in_the_nearest_neighborhood(self) -> None:
        areas = [("West", box(0, 0, 1000, 1000)), ("East", box(1100, 0, 2000, 1000))]
        self.assertEqual(area_of(Point(500, 500), areas), "West")
        self.assertEqual(area_of(Point(1080, 500), areas), "East")
        self.assertIsNone(area_of(Point(5000, 500), areas))


class AddLineTest(unittest.TestCase):
    def assert_drawn(self, edges: list[Edge], points: Coordinates, color: str) -> None:
        self.assertTrue(all(near(points, [edge.points for edge in edges if color in edge.colors])))

    def test_services_of_one_color_are_drawn_once(self) -> None:
        edges = network((line((0, 0), (0, 5000)), BLUE), (line((10, 0), (10, 5000)), BLUE))
        self.assertEqual([edge.colors for edge in edges], [{BLUE}])

    def test_colors_share_a_corridor_and_split_where_they_part(self) -> None:
        trunk = line((0, 0), (0, 4000))
        branch = line((10, 0), (10, 2000), (2000, 2000))
        edges = network((trunk, BLUE), (branch, ORANGE))
        self.assertEqual(sorted(len(edge.colors) for edge in edges), [1, 1, 2])
        self.assert_drawn(edges, trunk, BLUE)
        self.assert_drawn(edges, branch, ORANGE)

    def test_a_crossing_isnt_shared(self) -> None:
        edges = network((line((0, -2000), (0, 2000)), BLUE), (line((-2000, 0), (2000, 0)), ORANGE))
        self.assertEqual([edge.colors for edge in edges], [{BLUE}, {ORANGE}])

    def test_crossing_a_line_just_before_joining_another_leaves_no_kink(self) -> None:
        # As the 7 crosses the R at a slant, 100 m before it joins the N and W.
        crossed = line((-600, -400), (600, 400))
        joined = line((200, 0), (3000, 0))
        along = line((-2000, 0), (3000, 0))
        edges = network((joined, BLUE), (crossed, ORANGE), (along, GREEN))
        drawn = [y for edge in edges if GREEN in edge.colors for _, y in edge.points]
        self.assertLess(max(map(abs, drawn)), 1)
        self.assert_drawn(edges, along, GREEN)

    def test_following_two_corridors_briefly_leaves_no_gap(self) -> None:
        along = line((0, 0), (0, 400))
        edges = network(
            (line((-2000, 0), (0, 0), (0, 200), (-2000, 200)), BLUE),
            (line((2000, 210), (0, 210), (0, 400), (2000, 400)), ORANGE),
            (along, GREEN),
        )
        self.assert_drawn(edges, along, GREEN)


class NameStopsTest(unittest.TestCase):
    def test_unnamed_and_misspelled_stops_take_their_stations_name(self) -> None:
        def node(lon: float, **tags: str) -> Element:
            return {"type": "node", "id": 1, "lat": 38.9, "lon": lon, "tags": tags}

        to_meters = Transformer.from_crs("EPSG:4326", "EPSG:32618", always_xy=True)
        stations = [node(-77.0, name="Deanwood"), node(-77.002, name="Landover")]
        # The third is nearer to another station than its own, and the last is near none.
        stops = [node(-77.0001), node(-77.0021, name="Landovr"), node(-77.0019, name="Deanwood"), node(-77.1)]
        named = name_stops(stops, stations, to_meters)
        self.assertEqual([stop["tags"].get("name") for stop in named], ["Deanwood", "Landover", "Deanwood", None])


class LineFeaturesTest(unittest.TestCase):
    def test_colors_keep_their_sides_whichever_way_the_path_was_drawn(self) -> None:
        for points in ([(0.0, 0.0), (0.0, 1000.0)], [(0.0, 1000.0), (0.0, 0.0)]):
            features = line_features([Edge(points, {ORANGE, BLUE})], lambda x, y: (x, y))
            self.assertEqual([f["properties"] for f in features], [{"color": BLUE, "slot": -0.5}, {"color": ORANGE, "slot": 0.5}])
            self.assertEqual(features[0]["geometry"]["coordinates"], [(0, 0), (0, 1000)])


if __name__ == "__main__":
    unittest.main()
