"""Tests of the served manifest: `uv run python -m unittest served_manifest_test`."""

import unittest

from served_manifest import BOUNDS_UNITS, served_manifest, stored


class ServedManifestTest(unittest.TestCase):
    def test_tiles_become_columns_without_what_the_app_does_not_read(self) -> None:
        tile = {"x": 1, "y": 2, "buildings": 3, "bytes": 99, "minX": -1, "minY": 256, "maxX": 65_535, "maxY": 65_536}
        manifest = {"format": "SLB2", "maxHeightM": 5.0, "tiles": [tile, {**tile, "y": 3}]}
        self.assertEqual(
            served_manifest("buildings", manifest),
            {
                "format": "SLB2",
                "maxHeightM": 5.0,
                "boundsUnits": 256,
                "tiles": {
                    "x": [1, 1],
                    "y": [2, 3],
                    "buildings": [3, 3],
                    "minX": [-1, -1],
                    "minY": [1, 1],
                    "maxX": [256, 256],
                    "maxY": [257, 257],
                },
            },
        )

    def test_a_layer_without_bounds(self) -> None:
        tile = {"x": 1, "y": 2, "nodes": 3, "edges": 4, "bytes": 99, "minX": 0}
        self.assertEqual(
            served_manifest("walk", {"tiles": [tile]}), {"tiles": {"x": [1], "y": [2], "nodes": [3], "edges": [4]}}
        )

    def test_bounds_are_never_inside_the_exact_ones_nor_in_another_tile(self) -> None:
        for value in range(-600, 600):
            low = stored("minX", value) * BOUNDS_UNITS
            high = stored("maxX", value) * BOUNDS_UNITS - 1
            self.assertTrue(value - BOUNDS_UNITS < low <= value <= high < value + BOUNDS_UNITS, value)
            self.assertEqual((low // 65_536, high // 65_536), (value // 65_536, value // 65_536))


if __name__ == "__main__":
    unittest.main()
