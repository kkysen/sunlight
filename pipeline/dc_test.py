"""Tests of reading Washington, DC's sources: `uv run python -m unittest dc_test`."""

import csv
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import shapely

from canopy_raster import CELL_FT, CELLS, FT
from dc_download import fill_heights, roof_height
from dc_guarded import DOME_FROM_M, DOME_STEP_M, dome_layers, needs_height, roof_ft


class HeightTest(unittest.TestCase):
    def test_a_roof_is_not_its_spire_and_is_in_feet(self) -> None:
        self.assertEqual(roof_height(3.048, 30), "10.00")
        self.assertEqual(roof_height(0, 6.096), "20.00")
        self.assertEqual(roof_height(None, 6.096), "20.00")
        self.assertEqual(roof_height(0, None), "")

    def test_fills_only_missing_heights_of_what_stands(self) -> None:
        square = "POLYGON ((0 0, 0 1, 1 1, 1 0, 0 0))"
        with tempfile.TemporaryDirectory() as directory:
            page = Path(directory, "page-0.csv")
            with page.open("w", newline="", encoding="utf-8") as f:
                csv.writer(f).writerows([["height_roof", "the_geom"], ["5", square], ["", square], ["", square], ["", square], ["", ""]])
            # A building, one that's gone, and one the survey doesn't reach.
            with patch("dc_download.sample_heights", return_value=[3.048, 0.5, None]) as sample, patch("builtins.print"):
                fill_heights(Path(directory))
            self.assertEqual(len(sample.call_args.args[0]), 3)
            with page.open(newline="", encoding="utf-8") as f:
                self.assertEqual([row["height_roof"] for row in csv.DictReader(f)], ["5", "10.00", "", "", ""])
            self.assertEqual([path.name for path in Path(directory).iterdir()], ["page-0.csv"])


class GuardedTest(unittest.TestCase):
    def test_a_roof_is_the_median_of_what_stands_in_the_footprint(self) -> None:
        # On both sides of the edge between two tiles, 10 m high with a spire, and a yard that only a corner stands in.
        roof, spire = 10.0, 40.0
        west, east = np.zeros((CELLS, CELLS), np.float32), np.zeros((CELLS, CELLS), np.float32)
        west[:100, -100:] = roof
        east[:100, :100] = roof
        east[:10, :10] = spire
        nothing = np.zeros((0, 23), np.uint8)
        rasters = {(0, 0): (west, nothing), (1, 0): (east, nothing)}
        side = 100 * CELL_FT
        building = shapely.box(2500 - side, 2500 - side, 2500 + side, 2500)
        self.assertAlmostEqual(roof_ft(building, rasters) or 0, roof / FT, places=2)
        self.assertIsNone(roof_ft(shapely.box(2500, 2500 - 3 * side, 2500 + side, 2500), rasters))
        self.assertIsNone(roof_ft(shapely.box(9000, 0, 9100, 100), rasters))

    def test_only_flattened_buildings_are_filled_in(self) -> None:
        for height, needed in (("", True), ("0.72", True), ("30.5", False)):
            self.assertEqual(needs_height({"height_roof": height, "the_geom": "POINT (0 0)"}), needed)
        self.assertFalse(needs_height({"height_roof": "", "the_geom": ""}))

    def test_a_dome_is_layers_that_narrow(self) -> None:
        # A cone 20 m in radius at the first step, and 0 at 40 m over it.
        turn, up = np.meshgrid(np.linspace(0, 2 * np.pi, 60, endpoint=False), np.arange(0, 40.5, 0.5))
        radius = 20 - up / 2
        cone = np.column_stack([(radius * np.cos(turn)).ravel(), (radius * np.sin(turn)).ravel(), (DOME_FROM_M + up).ravel()])
        layers = dome_layers(cone)
        self.assertEqual(len(layers), 40 / DOME_STEP_M)
        for i, (outline, height) in enumerate(layers):
            self.assertAlmostEqual(outline.bounds[2], 20 - i * DOME_STEP_M / 2, places=1)
            self.assertAlmostEqual(height, DOME_FROM_M + (i + 0.5) * DOME_STEP_M)


if __name__ == "__main__":
    unittest.main()
