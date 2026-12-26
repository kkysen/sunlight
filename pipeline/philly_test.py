"""Tests of reading Philadelphia's sources: `uv run python -m unittest philly_test`."""

import unittest

from philly_download import Feature, footprint_row, latin_name, roof_height
from tree_crown import species_for


class RowTest(unittest.TestCase):
    def test_a_roof_is_not_its_spire(self) -> None:
        self.assertEqual(roof_height(170, 558.2), "170")
        self.assertEqual(roof_height(None, 12.5), "12.5")
        self.assertEqual(roof_height(0, 12.5), "12.5")
        self.assertEqual(roof_height(None, 0), "")

    def test_leaves_out_platforms_listed_as_buildings(self) -> None:
        def height(bin_number: int) -> str:
            feature: Feature = {
                "properties": {"objectid": 1, "bin": bin_number, "fcode": 1810, "base_elevation": 9.95, "approx_hgt": 13, "max_hgt": 20},
                "geometry": None,
            }
            return footprint_row(feature)["height_roof"]

        self.assertEqual(height(3998000), "")
        self.assertEqual(height(3998001), "13")

    def test_species_match_new_yorks_names(self) -> None:
        self.assertEqual(latin_name("PLATANUS X ACERIFOLIA - LONDON PLANETREE"), "Platanus x acerifolia - London planetree")
        for name, code in (
            ("PLATANUS X ACERIFOLIA - LONDON PLANETREE", "PLAC"),
            ("PRUNUS  X YEDOENSIS - YOSHINO CHERRY", "PRSE2"),
            ("GLEDITSIA TRIACANTHOS INERMIS - THORNLESS HONEYLOCUST", "GLTR"),
            ("", "pooled"),
        ):
            self.assertEqual(species_for(latin_name(name))[0].code, code)
        self.assertTrue(species_for(latin_name("ILEX OPACA - AMERICAN HOLLY"))[1])


if __name__ == "__main__":
    unittest.main()
