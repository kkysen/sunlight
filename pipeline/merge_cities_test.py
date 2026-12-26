"""Tests of joining the cities' data: `uv run python -m unittest merge_cities_test`."""

import unittest

from deckformat import Deck, DeckDocument
from merge_cities import Manifest, merge_decks, merge_manifests


def manifest(**fields: object) -> Manifest:
    return {"format": "SLB1", "source": {"dataset": "a"}, "buildings": 2, "maxHeightM": 30.5, "tiles": [{"x": 5, "y": 1}], **fields}


class MergeTest(unittest.TestCase):
    def test_totals_and_tiles_join(self) -> None:
        merged = merge_manifests(
            [manifest(), manifest(source={"dataset": "b"}, buildings=3, maxHeightM=20.0, tiles=[{"x": 4, "y": 9}])]
        )
        self.assertEqual(
            merged,
            {
                "format": "SLB1",
                "source": {"cities": [{"dataset": "a"}, {"dataset": "b"}]},
                "buildings": 5,
                "maxHeightM": 30.5,
                "tiles": [{"x": 4, "y": 9}, {"x": 5, "y": 1}],
            },
        )

    def test_the_lowest_ground_is_the_lower_citys(self) -> None:
        a = {"minM": -3.0, "maxM": 9.0, "tiles": []}
        self.assertEqual(merge_manifests([a, {**a, "minM": -5.0}])["minM"], -5.0)

    def test_what_cannot_join_is_refused(self) -> None:
        for other in (manifest(), manifest(format="SLB2", tiles=[]), manifest(extra=1, tiles=[])):
            with self.assertRaises(ValueError):
                merge_manifests([manifest(), other])

    def test_decks_are_listed_one_city_after_another(self) -> None:
        a: DeckDocument = {"format": "decks1", "source": 1, "kinds": ["road"], "decks": [Deck(0, 9, 1, [])]}
        b: DeckDocument = {**a, "source": 2, "decks": [Deck(0, 7, 1, [])]}
        self.assertEqual(merge_decks([a, b])["decks"], [Deck(0, 9, 1, []), Deck(0, 7, 1, [])])
        with self.assertRaises(ValueError):
            merge_decks([a, {**b, "kinds": ["rail"]}])


if __name__ == "__main__":
    unittest.main()
