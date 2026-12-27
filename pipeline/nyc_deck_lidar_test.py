"""Tests of picking which parts of a LAZ file to read: `uv run python -m unittest nyc_deck_lidar_test`."""

import unittest

import numpy as np
import shapely

from deck_build import FloatArray
from nyc_deck_lidar import CLOSE_S, MORE, FlightPath, Look, chunks_during, close_look, cut_up, fit, passing, put_right

# A plane flying north at 200 ft/s, over y = 0 at 1,000 s, looking 500 ft to each side along an arc.
SPEED = 200.0
BEGIN = 1000.0
ARC = 1e-7


def flight(x: float = 0.0, count: int = 20) -> tuple[FloatArray, FloatArray]:
    """Returns from all over what a plane flying along `x` saw in 12 seconds."""
    seconds = np.linspace(BEGIN, BEGIN + 12, count)
    side = 500 * np.sin(np.arange(count) * 2.0)
    return np.column_stack([x + side, (seconds - BEGIN - ARC * side**2) * SPEED]), seconds


def path(x: float = 0.0) -> FlightPath:
    found = fit(*flight(x))
    assert found is not None
    return found


class FitTest(unittest.TestCase):
    def test_a_path_gives_when_each_place_was_seen(self) -> None:
        times = path().times(np.array([[0.0, 1000.0], [400.0, 1000.0]]))
        np.testing.assert_allclose(times, [1005.0, 1005.0 + ARC * 400**2], atol=0.01)

    def test_too_few_returns_give_none(self) -> None:
        self.assertIsNone(fit(*flight(count=4)))


class PassingTest(unittest.TestCase):
    bridge = shapely.box(-50, 1400, 50, 1600)

    def flights(self, paths: dict[int, FlightPath | None]) -> tuple[list[int], list[int]]:
        first, then = passing(paths, self.bridge)
        return [look[0] for look in first], [look[0] for look in then]

    def test_a_bridge_is_read_from_the_flight_closest_to_it_and_then_the_next(self) -> None:
        paths: dict[int, FlightPath | None] = {1: path(400.0), 2: path(100.0), 3: path(-10.0)}
        self.assertEqual(self.flights(paths), ([3], [2]))
        np.testing.assert_allclose(passing(paths, self.bridge)[0], [(3, 1007.0, 1008.0)], atol=0.1)

    def test_one_that_a_single_flight_saw_whole_is_then_read_from_those_that_saw_some(self) -> None:
        self.assertEqual(self.flights({1: path(-500.0), 2: path(), 3: path(3000.0)}), ([2], [1]))

    def test_one_that_none_saw_whole_is_read_from_all_that_saw_some(self) -> None:
        self.assertEqual(self.flights({1: path(-500.0), 2: path(500.0), 3: path(3000.0)}), ([1, 2], []))

    def test_a_laser_that_sweeps_in_circles_is_left_out(self) -> None:
        self.assertEqual(self.flights({1: path()._replace(off=4.0), 2: path(300.0), 3: path(200.0)}), ([3], [2]))


class PutRightTest(unittest.TestCase):
    def test_a_plane_that_is_late_is_read_later(self) -> None:
        places, seconds = flight()
        late = path()
        of, first, last = put_right((1, 1005.0 - late.off, 1006.0 + late.off), late, seconds + 0.2, places)
        np.testing.assert_allclose((first, last), (1005.2 - CLOSE_S, 1006.2 + CLOSE_S), atol=0.01)


class CutUpTest(unittest.TestCase):
    def test_a_long_bridge_is_in_pieces_that_cover_it(self) -> None:
        bridge = shapely.box(0, 0, 1000, 20)
        pieces = cut_up([bridge])
        self.assertEqual(len(pieces), 4)
        self.assertAlmostEqual(sum(piece.area for piece in pieces), bridge.area)


class ChunksDuringTest(unittest.TestCase):
    def during(self, at: list[int], flown: list[int], seconds: list[float], count: int, looks: list[Look]) -> dict[int, float]:
        return chunks_during(np.array(at), np.array(flown), np.array(seconds), count, looks)

    def test_a_flight_that_starts_over_is_read_each_time(self) -> None:
        seconds = [0.0, 1, 2, 3, 4, 0.5, 1.5, 2.5, 3.5, 4.5]
        self.assertEqual(sorted(self.during([*range(10)], [1] * 10, seconds, 10, [(1, 2.6, 2.9)])), [2, 7])

    def test_a_chunk_is_read_only_as_far_as_needed(self) -> None:
        shares = self.during([0, 1, 2], [1, 1, 1], [0.0, 1, 2], 3, [(1, 0.5, 1.25)])
        self.assertEqual(sorted(shares), [0, 1])
        self.assertAlmostEqual(shares[0], 1.0)
        self.assertAlmostEqual(shares[1], 0.25 + MORE)

    def test_those_between_the_ones_read_may_have_any_time_between(self) -> None:
        self.assertEqual(self.during([0, 4, 8], [1, 1, 1], [0.0, 4, 8], 9, [(1, 5.0, 5.1)]), dict.fromkeys([4, 5, 6, 7], 1.0))

    def test_where_the_flight_changes_there_may_be_either(self) -> None:
        for look in [(1, 50.0, 51.0), (2, 99.0, 99.5)]:
            self.assertEqual(self.during([0, 2, 4], [1, 2, 2], [0.0, 100, 102], 5, [look]), {0: 1.0, 1: 1.0})

    def test_a_close_look_is_at_the_likely_ones_and_the_next(self) -> None:
        found = close_look(np.array([0, 10, 20]), np.array([1, 1, 1]), np.array([0.0, 10, 20]), 21, [(1, 14.6, 14.7)])
        self.assertEqual(found, [14, 15, 16])


if __name__ == "__main__":
    unittest.main()
