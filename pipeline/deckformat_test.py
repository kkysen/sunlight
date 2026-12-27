"""Tests of the deck tiles: `uv run python -m unittest deckformat_test`."""

import json
import tempfile
import unittest
from pathlib import Path

from deckformat import KINDS, Deck, DeckDocument, decode_tile, encode_tile, read_city, tile_of, write_tiles

SQUARE = [[-73.99, 40.7], [-73.989999, 40.7], [-73.989999, 40.700003], [-73.99, 40.700003]]
HOLE = [[-73.99, 40.700001], [-73.989999, 40.700002], [-73.99, 40.700002]]
NEW_YORK = Deck(0, 10.5, 6.7, [SQUARE, HOLE])
BELOW = Deck(2, 4.0, -0.3, [[[lon, round(lat - 0.001, 6)] for lon, lat in SQUARE]])
BEAM = Deck(3, 32.0, 0.0, [SQUARE], 24.0)
PHILADELPHIA = Deck(1, 132.5, 0.0, [[[-75.2255, 39.96], [-75.2254, 39.96], [-75.2254, 39.9601]]])


def document(*decks: Deck) -> DeckDocument:
    return {"format": "decks1", "source": {"fetched": "then"}, "kinds": ["road", "rail", "foot", "beam"], "decks": list(decks)}


class DeckFormatTest(unittest.TestCase):
    def test_a_tile_reads_back_as_it_was(self) -> None:
        decks = [NEW_YORK, BELOW, PHILADELPHIA, BEAM]
        data = encode_tile(1, 2, decks)
        self.assertEqual(decode_tile(data), decks)
        self.assertEqual(json.loads(data)["decks"][3][4], 48)
        # Carried over from the ring before, and from the deck before.
        self.assertEqual(json.loads(data)["decks"][1], [2, 8, -3, [[0, -1002, 1, 0, 0, 3, -1, 0]]])

    def test_a_city_from_before_a_kind_was_added_still_has_them_all(self) -> None:
        with tempfile.TemporaryDirectory() as name:
            path = Path(name) / "decks.json"
            for kinds, fits in ((KINDS[:3], True), (KINDS, True), (["foot", "road"], False)):
                path.write_text(json.dumps({"format": "decks1", "source": {}, "kinds": kinds, "decks": [NEW_YORK]}))
                if fits:
                    self.assertEqual(read_city(path)["kinds"], KINDS)
                    self.assertEqual(read_city(path)["decks"], [NEW_YORK])
                else:
                    self.assertRaises(ValueError, read_city, path)

    def test_what_would_lose_precision_is_refused(self) -> None:
        for deck in (NEW_YORK._replace(top_m=10.3), NEW_YORK._replace(ground_m=0.25), Deck(0, 5, 1, [[[0.1234567, 1.0]]])):
            with self.assertRaises(ValueError):
                encode_tile(0, 0, [deck])

    def test_each_deck_is_in_the_tile_of_its_center(self) -> None:
        self.assertEqual(tile_of(NEW_YORK), (1206, 1540))
        with tempfile.TemporaryDirectory() as name:
            out = Path(name)
            (out / "12" / "9").mkdir(parents=True)
            (out / "12" / "9" / "9.json").touch()
            self.assertEqual(write_tiles(out, document(NEW_YORK, PHILADELPHIA, BELOW)), 2)
            index = json.loads((out / "index.json").read_text())
            files = sorted(str(path.relative_to(out)) for path in out.rglob("*.json"))
            self.assertEqual(files, [*(f"12/{t['x']}/{t['y']}.json" for t in index["tiles"]), "index.json"])
            tile = index["tiles"][1]
            data = (out / "12" / str(tile["x"]) / f"{tile['y']}.json").read_bytes()
            self.assertEqual(decode_tile(data), [NEW_YORK, BELOW])
            self.assertEqual(
                tile,
                {
                    "x": 1206,
                    "y": 1540,
                    "west": -73.99,
                    "south": 40.699,
                    "east": -73.989999,
                    "north": 40.700003,
                    "maxTopM": 10.5,
                    "decks": 2,
                    "bytes": len(data),
                },
            )

    def test_the_index_changes_with_any_deck(self) -> None:
        with tempfile.TemporaryDirectory() as name:
            out = Path(name)
            write_tiles(out, document(NEW_YORK))
            first = (out / "index.json").read_bytes()
            write_tiles(out, document(NEW_YORK._replace(ground_m=6.8)))
            self.assertNotEqual((out / "index.json").read_bytes(), first)


if __name__ == "__main__":
    unittest.main()
