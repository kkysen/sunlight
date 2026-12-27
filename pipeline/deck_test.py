"""Tests of cutting bridges into decks: `uv run python -m unittest deck_test`."""

import unittest

import numpy as np
import shapely

from deck_build import BRIDGE_DECK, FloatArray, Outline, Terrain, assign_heights, cut, seen_heights


class Slope(Terrain):
    """Ground at 0 m, or rising along x, or unknown."""

    def __init__(self, rise: float = 0.0, base: float = 0.0) -> None:
        self.rise = rise
        self.base = base

    def at(self, points_m: FloatArray) -> FloatArray:
        result: FloatArray = self.base + self.rise * points_m[:, 0]
        return result


class AssignHeightsTest(unittest.TestCase):
    def test_a_height_where_bridges_cross_goes_to_the_one_at_its_level(self) -> None:
        low = Outline("road", False, shapely.box(0, 45, 100, 55))
        high = Outline("rail", False, shapely.box(45, 0, 55, 100))
        points = np.array([[10.0, 50, 6], [90, 50, 6], [50, 10, 15], [50, 90, 15], [50, 50, 14.5], [50, 51, 6.5], [500, 500, 9]])
        self.assertEqual(assign_heights([low, high], points), 1)
        self.assertEqual(sorted(z for _, _, z in low.heights), [6, 6, 6.5])
        self.assertEqual(sorted(z for _, _, z in high.heights), [14.5, 15, 15])


class SeenHeightsTest(unittest.TestCase):
    outline = Outline("foot", False, shapely.box(0, 0, 40, 8))

    def returns(self, kind: int) -> FloatArray:
        x = np.linspace(0.5, 39.5, 400)
        return np.column_stack([x, np.full(400, 4.0), np.full(400, 7.5), np.full(400, float(kind))])

    def test_a_footbridge_takes_the_heights_of_its_deck(self) -> None:
        heights = seen_heights(self.outline, self.returns(BRIDGE_DECK), Slope())
        assert heights is not None
        self.assertEqual(np.unique(heights[:, 2]).tolist(), [7.5])

    def test_one_the_lidar_has_no_bridge_for_is_left_to_the_guess(self) -> None:
        self.assertIsNone(seen_heights(self.outline, self.returns(2), Slope()))


class CutTest(unittest.TestCase):
    outline = Outline("road", False, shapely.box(0, 0, 160, 10))

    def test_a_level_deck_is_one_piece(self) -> None:
        [piece] = cut(self.outline, np.array([[0.0, 5, 8], [160, 5, 8]]), Slope())
        self.assertEqual((piece.kind, piece.top_m, piece.ground_m), ("road", 8.0, 0.0))
        self.assertAlmostEqual(piece.shape.area, 1600, delta=1)

    def test_the_part_on_the_ground_is_left_out(self) -> None:
        # The ground reaches the deck's 8 m at x = 160, and is within 3 m of it from x = 100.
        pieces = cut(self.outline, np.array([[0.0, 5, 8], [160, 5, 8]]), Slope(rise=0.05))
        self.assertGreater(len(pieces), 0)
        far = max(piece.shape.bounds[2] for piece in pieces)
        self.assertGreater(far, 90)
        self.assertLess(far, 110)

    def test_a_ramp_is_cut_into_steps_that_do_not_overlap(self) -> None:
        pieces = cut(self.outline, np.array([[0.0, 5, 5], [80, 5, 10], [160, 5, 15]]), Slope())
        self.assertGreater(len(pieces), 5)
        total = sum(piece.shape.area for piece in pieces)
        self.assertAlmostEqual(total, 1600, delta=5)
        self.assertAlmostEqual(shapely.union_all([piece.shape for piece in pieces]).area, total, delta=5)

    def test_without_heights_it_clears_the_lowest_ground(self) -> None:
        [piece] = cut(self.outline, None, Slope(base=20))
        self.assertEqual((piece.top_m, piece.ground_m), (26.0, 20.0))

    def test_without_heights_or_ground_there_is_no_guess(self) -> None:
        self.assertEqual(cut(self.outline, None, Slope(base=float("nan"))), [])

    def test_over_unknown_ground_the_surveyed_height_is_kept(self) -> None:
        [piece] = cut(self.outline, np.array([[0.0, 5, 40]]), Slope(base=float("nan")))
        self.assertEqual((piece.top_m, piece.ground_m), (40.0, 0.0))


class EdgeTest(unittest.TestCase):
    def test_a_footbridge_past_the_known_ground_is_over_the_nearest(self) -> None:
        class Edge(Terrain):
            def __init__(self) -> None:
                pass

            def at(self, points_m: FloatArray) -> FloatArray:
                return np.where(points_m[:, 0] < 40, 20.0, np.nan)

        heights = np.array([[0.0, 4.0, 30.0], [80.0, 4.0, 30.0]])
        for kind, grounds in (("foot", {20.0}), ("road", {10.0})):
            pieces = cut(Outline(kind, False, shapely.box(0, 0, 80, 8)), heights, Edge())
            self.assertLessEqual({piece.ground_m for piece in pieces}, grounds)


if __name__ == "__main__":
    unittest.main()
