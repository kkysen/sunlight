"""Tests of the crown model and the `SLT2` round trip: `uv run python -m unittest tree_test`."""

import math
import unittest

import numpy as np

import tileformat as tf
import treeformat as trf
from tree_crown import crown, species_for


class CrownTest(unittest.TestCase):
    def test_london_plane_follows_its_noeast_equations(self) -> None:
        # 25 inches is 63.5 cm; PLAC's crown diameter is loglogw1, height and crown height quad.
        x = 63.5
        diameter = math.exp(-0.75195 + 2.41418 * math.log(math.log(x + 1)) + 0.01977 / 2)
        height = 3.29515 + 0.30021 * x - 0.00109 * x * x
        crown_height = 1.79463 + 0.22161 * x - 0.00068 * x * x
        c = crown("Platanus x acerifolia 'Bloodgood' - 'Bloodgood' London planetree", 25)
        self.assertAlmostEqual(c.radius_m, diameter / 2)
        self.assertAlmostEqual(c.top_m, height)
        self.assertAlmostEqual(c.base_m, height - crown_height)
        # A street plane of that size: a crown about 15 m across, from about 5 m up to 18 m.
        self.assertAlmostEqual(c.radius_m, 7.46, places=2)
        self.assertAlmostEqual(c.base_m, 4.84, places=2)
        self.assertAlmostEqual(c.top_m, 17.96, places=2)
        self.assertFalse(c.evergreen)

    def test_fallbacks(self) -> None:
        self.assertEqual(species_for("Platanus occidentalis - American sycamore")[0].code, "PLAC")
        self.assertEqual(species_for("Cercis canadensis - eastern redbud")[0].code, "pooled")
        self.assertEqual(species_for("Unknown - Unknown")[0].code, "pooled")
        self.assertEqual(species_for("Pinus nigra - Austrian pine"), (species_for("Pinus strobus - white pine")[0], True))
        self.assertTrue(crown("Picea pungens - blue spruce", 10).evergreen)
        # A conifer that drops its needles.
        self.assertFalse(crown("Metasequoia glyptostroboides - dawn redwood", 10).evergreen)

    def test_crowns_never_shrink_as_trunks_grow(self) -> None:
        for name in ("Ulmus americana - American elm", "Tilia cordata - littleleaf linden", "Unknown - Unknown"):
            previous = crown(name, 1)
            for dbh in range(2, 101):
                c = crown(name, dbh)
                self.assertGreaterEqual(c.radius_m, previous.radius_m, (name, dbh))
                self.assertGreaterEqual(c.top_m, previous.top_m, (name, dbh))
                self.assertGreaterEqual(c.base_m, 0)
                self.assertGreater(c.top_m, c.base_m)
                previous = c


class FormatTest(unittest.TestCase):
    def test_round_trip(self) -> None:
        tx, ty = 9650, 12320
        ox, oy = tx * tf.TILE_UNITS, ty * tf.TILE_UNITS
        trees = [
            trf.Tree(ox + 100, oy + 200, 35, 20, 70, False),
            trf.Tree(ox - 5, oy + 65_600, 1, 0, 1, True),
        ]
        decoded = trf.decode_tile(trf.encode_tile(tx, ty, trees))
        self.assertEqual((decoded.z, decoded.x, decoded.y), (15, tx, ty))
        # Each trunk decodes to the middle of its 16-unit cell.
        self.assertEqual(decoded.trees, [trf.Tree(104, 200, 35, 20, 70, False), trf.Tree(-8, 65_608, 1, 0, 1, True)])
        self.assertEqual(trf.encode_tile(tx, ty, [trf.quantize(t) for t in trees]), trf.encode_tile(tx, ty, trees))

    def test_a_trunk_stays_in_its_tile(self) -> None:
        for x, middle in ((0, 8), (15, 8), (65_535, 65_528)):
            self.assertEqual(trf.quantize(trf.Tree(x, x, 1, 0, 1, False)), trf.Tree(middle, middle, 1, 0, 1, False))

    def test_reads_an_old_tile(self) -> None:
        values = [15, 9650, 12320, 1, 200, 5, 35, 20, 70, 1]
        data = b"SLT1" + tf.varint_encode(np.array(values, dtype=np.uint64))
        self.assertEqual(trf.decode_tile(data).trees, [trf.Tree(100, -3, 35, 20, 70, True)])


if __name__ == "__main__":
    unittest.main()
