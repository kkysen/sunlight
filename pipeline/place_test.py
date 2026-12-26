"""Tests of `place_build.py`: `uv run python -m unittest place_test`."""

import json
import tempfile
import unittest
from pathlib import Path

from place_build import Place, distinct, place_of, words, write


class PlaceTest(unittest.TestCase):
    def test_words_are_as_the_app_splits_them(self) -> None:
        # The same as in `src/placeSearch.test.ts`.
        self.assertEqual(words("Joe’s Café & Bar, St. Mark's"), ["joes", "cafe", "bar", "st", "marks"])

    def test_only_places_to_walk_to(self) -> None:
        market = place_of({"name": "Reading Terminal Market", "amenity": "marketplace", "wikidata": "Q1", "building": "yes"}, 1, 2)
        assert market is not None
        self.assertEqual((market.kind, market.notable), ("marketplace", True))
        self.assertIsNone(place_of({"name": "Lot 5", "amenity": "parking"}, 0, 0))
        self.assertIsNone(place_of({"name": "Market Street", "highway": "primary"}, 0, 0))
        self.assertIsNone(place_of({"name": "Exit 2", "railway": "subway_entrance"}, 0, 0))
        self.assertIsNone(place_of({"amenity": "cafe"}, 0, 0))

    def test_railways_are_named(self) -> None:
        def kind(**tags: str) -> str | None:
            place = place_of({"name": "Woodside", "railway": "station", **tags}, 0, 0)
            return None if place is None else place.kind

        self.assertEqual(kind(train="yes", network="LIRR"), "rail:LIRR")
        self.assertEqual(kind(network="Amtrak;NJ Transit;LIRR"), "rail:Amtrak, NJ Transit, LIRR")
        self.assertEqual(kind(station="light_rail", network="AirTrain JFK"), "rail:AirTrain JFK")
        self.assertEqual(kind(station="subway", subway="yes", network="NYC Subway"), "station")
        self.assertEqual(kind(station="light_rail", network="SEPTA"), "station")
        self.assertEqual(kind(train="yes"), "station")
        rail = Place("Woodside", "", "rail:LIRR", 0, 0, False)
        subway = Place("Woodside", "", "station", 0, 0, False)
        self.assertEqual(len(distinct([rail, rail, subway])), 2)

    def test_other_names_are_kept_once(self) -> None:
        place = place_of({"name": "Museum of Modern Art", "short_name": "MoMA", "alt_name": "The Modern Museum", "tourism": "museum"}, 0, 0)
        assert place is not None
        self.assertEqual(place.also, "the moma")

    def test_copies_of_a_place_are_listed_once(self) -> None:
        def cafe(lng: float, **tags: str) -> Place:
            place = place_of({"name": "Corner Cafe", "amenity": "cafe", **tags}, lng, 40)
            assert place is not None
            return place

        found = distinct([cafe(-75.0), cafe(-75.0005, wikidata="Q2"), cafe(-75.1)])
        self.assertEqual([(place.lng, place.notable) for place in found], [(-75.1, False), (-75.0005, True)])

    def test_a_place_is_in_the_file_of_each_word(self) -> None:
        places = [p for p in (place_of({"name": "The Reading Market", "shop": "deli", "alt_name": "Old Deli"}, -75.16, 39.95),) if p]
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder) / "philly"
            write(places, out, {})
            manifest = json.loads((out / "manifest.json").read_text())
            self.assertEqual(manifest["files"], ["de", "ma", "ol", "re"])
            for start in manifest["files"]:
                self.assertEqual(json.loads((out / f"{start}.json").read_text())["places"], [["The Reading Market", 0, -7516000, 3995000, 0, "old deli"]])


if __name__ == "__main__":
    unittest.main()
