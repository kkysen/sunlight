"""Tests of the LiDAR crown steps: `uv run python -m unittest canopy_test`."""

import tempfile
import unittest
from pathlib import Path

import numpy as np

import canopy_crowns as cc
from canopy_merge import in_inventory
from canopy_raster import BINS, CELL_FT, CELLS, TILE_FT, ground_heights, replacing

CELL_M = cc.CELL_M


def domes(size: int, trees: list[tuple[float, float, float, float]]) -> cc.Mosaic:
    """Canopy heights of round crowns (row, column, and radius in cells, and top in meters), and returns from 4 m up to them."""
    rows, cols = np.ogrid[:size, :size]
    top = np.zeros((size, size), np.float32)
    for row, col, radius, top_m in trees:
        squared = ((rows - row) ** 2 + (cols - col) ** 2) / radius**2
        top = np.maximum(top, np.where(squared < 1, top_m - 4 * squared, 0).astype(np.float32))
    bins = np.arange(BINS) * cc.BIN_M
    hist = ((bins >= 4) & (bins < top[..., None])).astype(np.uint8) * 10
    return top, hist


class SplitTest(unittest.TestCase):
    def test_a_lone_crown(self) -> None:
        found = cc.split(*domes(100, [(50, 40, 10, 14)]))
        self.assertEqual(len(found), 1)
        row, col, radius, base, top = found[0]
        self.assertAlmostEqual(row, 50, delta=0.1)
        self.assertAlmostEqual(col, 40, delta=0.1)
        self.assertAlmostEqual(radius, 10 * CELL_M, delta=0.3)
        self.assertAlmostEqual(top, 14, delta=0.1)
        # A tenth of the way up the returns, which are even from 4 m to about 14 m.
        self.assertGreater(base, 4)
        self.assertLess(base, 5.5)

    def test_touching_crowns_are_split(self) -> None:
        found = cc.split(*domes(120, [(60, 40, 12, 15), (60, 62, 12, 18)]))
        self.assertEqual(len(found), 2)
        self.assertEqual(sorted(np.rint(found[:, 4])), [15, 18])

    def test_a_wall_beside_a_tree_does_not_raise_it(self) -> None:
        top, hist = domes(100, [(50, 40, 10, 14)])
        # Two cells of a 40 m wall along the crown's east side.
        top[35:65, 49:51] = 40
        found = cc.split(top, hist)
        self.assertEqual(len(found), 1)
        self.assertLess(found[0, 4], 15)

    def test_low_and_small_patches_are_left_out(self) -> None:
        self.assertEqual(len(cc.split(*domes(60, [(30, 30, 8, 2.8)]))), 0)
        self.assertEqual(len(cc.split(*domes(60, [(30, 30, 1.5, 10)]))), 0)
        self.assertEqual(len(cc.split(*domes(60, []))), 0)

    def test_a_marsh_is_not_a_tree(self) -> None:
        self.assertEqual(len(cc.split(*domes(100, [(50, 50, 6 / CELL_M, 3.5)]))), 0)
        self.assertEqual(len(cc.split(*domes(100, [(50, 50, 6 / CELL_M, 8)]))), 1)


class TileEdgeTest(unittest.TestCase):
    def test_a_crown_on_an_edge_is_found_once(self) -> None:
        # Two tiles side by side, with crowns on their shared edge and in each.
        crowns = [
            (300.0, CELLS + 0.0, 12.0, 20.0),
            (700, CELLS - 8, 14, 16),
            (700, CELLS + 14, 12, 12),
            (900, 500, 9, 9),
        ]
        top = np.zeros((CELLS, 2 * CELLS), np.float32)
        hist = np.zeros((CELLS, 2 * CELLS, BINS), np.uint8)
        for row, col, radius, top_m in crowns:
            r, c = int(row) - 50, int(col) - 50
            t, h = domes(100, [(50, 50, radius, top_m)])
            taller = t > top[r : r + 100, c : c + 100]
            top[r : r + 100, c : c + 100][taller] = t[taller]
            hist[r : r + 100, c : c + 100][taller] = h[taller]
        with tempfile.TemporaryDirectory() as name:
            work = Path(name)
            for i, x in enumerate((400, 401)):
                part = np.s_[:, i * CELLS : (i + 1) * CELLS]
                np.savez(work / f"{x}_80.npz", top=np.rint(top[part] * 100).astype(np.uint16), hist=hist[part])
                np.save(work / f"{x}_80.npy", np.packbits(top[part] > 0, axis=1))
            found = []
            for x in (400, 401):
                cc.build(work, work, x, 80, work / "out.npy", 2263)
                found.append(np.load(work / "out.npy"))
        self.assertEqual([len(f) for f in found], [2, 2])
        every = np.concatenate(found)
        x_ft, y_ft = cc.Transformer.from_crs(4326, 2263, always_xy=True).transform(every[:, 0], every[:, 1])
        got = [((81 * TILE_FT - y) / CELL_FT - 0.5, (x - 400 * TILE_FT) / CELL_FT - 0.5) for x, y in zip(x_ft, y_ft)]

        def by_place(crown: tuple[float, ...]) -> tuple[int, float]:
            return round(crown[0] / 50), crown[1]

        for (row, col), (want_row, want_col, _, _) in zip(sorted(got, key=by_place), sorted(crowns, key=by_place)):
            self.assertAlmostEqual(row, want_row, delta=1.5)
            self.assertAlmostEqual(col, want_col, delta=3)


class GroundTest(unittest.TestCase):
    def test_gaps_take_the_nearest_ground(self) -> None:
        # Ground at 5 m on the west half and 9 m on the east, with none in the middle.
        rows, cols = np.meshgrid(
            np.arange(0, CELLS, 4), np.r_[0 : CELLS // 2 - 20 : 4, CELLS // 2 + 20 : CELLS : 4], indexing="ij"
        )
        cell = (rows * CELLS + cols).reshape(-1)
        ground = ground_heights(cell, np.where(cols < CELLS // 2, 5.0, 9.0).reshape(-1))
        self.assertAlmostEqual(ground[800, CELLS // 2 - 15], 5)
        self.assertAlmostEqual(ground[800, CELLS // 2 + 15], 9)


class ReplacingTest(unittest.TestCase):
    def test_a_partial_run_keeps_the_other_tiles_and_a_full_one_does_not(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "crowns"
            for keep, name, expected in [(True, "a", "a"), (True, "b", "ab"), (False, "c", "c")]:
                with replacing(out, keep) as partial:
                    (partial / name).write_text(name)
                self.assertEqual("".join(sorted(p.name for p in out.iterdir())), expected)
            with self.assertRaises(KeyError), replacing(out, True) as partial:
                (partial / "d").write_text("d")
                raise KeyError
            self.assertEqual([p.name for p in out.iterdir()], ["c"])


class InventoryTest(unittest.TestCase):
    def test_matches_a_trunk_under_a_crown_and_a_crown_under_a_tree(self) -> None:
        trees = np.array([[0, 0, 5.0], [100, 0, 1]])
        # The third's middle is under the first tree's crown, but half of it isn't.
        crowns = np.array([[4.5, 0, 1.0], [103, 0, 4], [0, 4.5, 3], [106, 0, 4], [50, 50, 9]])
        self.assertEqual(in_inventory(crowns, trees).tolist(), [True, True, False, False, False])
        self.assertEqual(in_inventory(crowns, trees[:0]).tolist(), [False] * 5)
        self.assertEqual(in_inventory(crowns[:0], trees).tolist(), [])


if __name__ == "__main__":
    unittest.main()
