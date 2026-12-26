import csv
import json
import tempfile
import unittest
from pathlib import Path

from address_build import keys, numbers, read, shown, street_words, write
from address_download import COLUMNS


class StreetTest(unittest.TestCase):
    def test_words_are_spelled_out(self) -> None:
        # The same cases are in `src/addressSearch.test.ts`.
        for street, expected in {
            "E 5TH ST": "east 5 street",
            "ST MARKS PL": "saint marks place",
            "AVE ST JOHN": "avenue saint john",
            "BAY ST S": "bay street south",
            "MC DONALD AVE": "mcdonald avenue",
            "MAC DOUGAL ST": "macdougal street",
            "GRAND CONC": "grand concourse",
            "AVE N": "avenue north",
            "BCH 85 ST": "beach 85 street",
            "D'AURIA ST": "dauria street",
        }.items():
            self.assertEqual(" ".join(street_words(street)), expected)

    def test_keys_are_of_telling_words(self) -> None:
        self.assertEqual(keys(street_words("W 125 ST")), {"125"})
        self.assertEqual(keys(street_words("ST MARKS PL")), {"sai", "mar"})
        # Nothing in it is telling, so every word is.
        self.assertEqual(keys(street_words("AVE N")), {"ave", "nor"})

    def test_names_are_shown_as_people_write_them(self) -> None:
        for street, expected in {"5 AVE": "5th Ave", "W 112 ST": "W 112th St", "N 22ND ST": "N 22nd St", "BCH 3 ST": "Beach 3rd St",
                                 "MC DONALD AVE": "McDonald Ave", "O'BRIEN PL": "O'Brien Pl",
                                 "AVE OF THE AMERICAS": "Ave of the Americas", "CO-OP CITY BLVD": "Co-Op City Blvd"}.items():
            self.assertEqual(shown(street), expected)


class NumberTest(unittest.TestCase):
    def test_ranges_cover_one_side_of_the_street(self) -> None:
        self.assertEqual(numbers("750", "", "754"), ["750", "752", "754"])
        self.assertEqual(numbers("89-01", "", "89-05"), ["89-01", "89-03", "89-05"])
        self.assertEqual(numbers("99-61", "", "101-05"), ["99-61"])
        self.assertEqual(numbers("10", "", "9000"), ["10"])
        self.assertEqual(numbers("10", "", ""), ["10"])

    def test_suffixes(self) -> None:
        self.assertEqual(numbers("12", "A", ""), ["12A"])
        self.assertEqual(numbers("12", "1/2", ""), [])
        self.assertEqual(numbers("12", "REAR", ""), [])


class BuildTest(unittest.TestCase):
    def test_round_trip(self) -> None:
        rows = [
            ["1", "10", "", "14", "AVE OF THE AMERICAS", "10001", "Manhattan", "-74.00000", "40.70000"],
            ["2", "12", "", "", "AVE OF THE AMERICAS", "10001", "Manhattan", "-74.00010", "40.70020"],
            ["3", "9", "", "", "6 AVE", "11215", "Brooklyn", "-73.90000", "40.60000"],
        ]
        with tempfile.TemporaryDirectory() as name:
            points = Path(name) / "points"
            points.mkdir()
            with (points / "0.csv").open("w", newline="") as file:
                writer = csv.writer(file)
                writer.writerow(COLUMNS)
                writer.writerows(rows)
            out = Path(name) / "out"
            write(read(points), out, {"data": "test"})
            manifest = json.loads((out / "manifest.json").read_text())
            self.assertEqual(manifest["files"], ["6", "ame", "of", "the"])
            self.assertEqual(manifest["addresses"], 4)
            streets = json.loads((out / "6.json").read_text())["streets"]
            self.assertEqual(streets, [
                ["6th Ave", "Brooklyn", "11215", "9", [-7390000, 4060000]],
                # 12 has its own point, and 14 only the range's.
                ["Ave of the Americas", "Manhattan", "10001", "10 12 14", [-7400000, 4070000, -10, 20, 10, -20], "6th Ave"],
            ])


if __name__ == "__main__":
    unittest.main()
