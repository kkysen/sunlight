"""Tests of re-encoding tiles of the formats before the current ones: `uv run python -m unittest upgrade_tiles_test`."""

import tempfile
import unittest
from pathlib import Path

import numpy as np

import tileformat as tf
import treeformat as trf
from upgrade_tiles import upgrade_layer


def varints(magic: bytes, *values: int) -> bytes:
    return magic + tf.varint_encode(np.array(values, dtype=np.uint64))


class UpgradeTest(unittest.TestCase):
    def upgrade(self, data: bytes, form: str, total: str) -> tuple[dict[str, object], dict[str, bytes]]:
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "15/9650/12320.bin"
            path.parent.mkdir(parents=True)
            path.write_bytes(data)
            manifest = {"format": form, total: 9, "maxHeightM": 5.0, "tiles": [{"x": 9650, "y": 12320}]}
            return upgrade_layer(manifest, Path(d))

    def test_buildings_are_rounded_and_slivers_dropped(self) -> None:
        # A counterclockwise square from (-3, 6) to (101, 110), then one a unit wide.
        square = [80, 1, 1, 4, 5, 12, 0, 208, 208, 0, 0, 207]
        sliver = [30, 1, 1, 4, 0, 0, 0, 2, 2, 0, 0, 1]
        manifest, tiles = self.upgrade(varints(b"SLB1", 15, 9650, 12320, 2, *square, *sliver), "SLB1", "buildings")
        data = tiles["15/9650/12320.bin"]
        bounds = {"minX": -4, "minY": 8, "maxX": 100, "maxY": 112}
        entry = {"x": 9650, "y": 12320, "buildings": 1, "bytes": len(data), **bounds}
        self.assertEqual(manifest, {"format": "SLB2", "buildings": 1, "maxHeightM": 5.0, "tiles": [entry]})
        (building,) = tf.decode_tile(data).buildings
        self.assertEqual(building.height_dm, 80)
        self.assertEqual(building.polygons[0][0].tolist(), [[-4, 8], [-4, 112], [100, 112], [100, 8]])

    def test_a_tile_left_with_nothing_is_dropped(self) -> None:
        manifest, tiles = self.upgrade(varints(b"SLB1", 15, 9650, 12320, 1, 30, 1, 1, 3, 0, 0, 0, 2, 2, 0), "SLB1", "buildings")
        self.assertEqual((manifest["tiles"], manifest["buildings"], tiles), ([], 0, {}))

    def test_trees_keep_their_order_and_crowns_stay_in_bounds(self) -> None:
        data = varints(b"SLT1", 15, 9650, 12320, 2, 200, 200, 35, 20, 70, 1, 0, 2000, 10, 0, 30, 0)
        manifest, tiles = self.upgrade(data, "SLT1", "trees")
        trees = trf.decode_tile(tiles["15/9650/12320.bin"]).trees
        self.assertEqual(trees, [trf.Tree(104, 104, 35, 20, 70, True), trf.Tree(104, 1096, 10, 0, 30, False)])
        self.assertEqual((manifest["format"], manifest["trees"]), ("SLT2", 2))
        (entry,) = manifest["tiles"]  # type: ignore[misc]
        # 3.5 m rounds up to 248 units here, and 1 m is 71.
        self.assertEqual([entry[k] for k in ("minX", "minY", "maxX", "maxY")], [-144, -144, 352, 1167])

    def test_current_tiles_are_left_alone(self) -> None:
        manifest = {"format": "SLB2", "tiles": [{"x": 1, "y": 2}]}
        self.assertEqual(upgrade_layer(manifest, Path("missing")), (manifest, {}))


if __name__ == "__main__":
    unittest.main()
