"""The `SLE1` tile checked in as `src/fixtures/terrain-tile.bin`, which the app's decoder tests read.

`terrainTiles.test.ts` rebuilds the same elevations from the same integer formula and compares them
with what it decodes, so the TypeScript decoder is checked against `terrainformat.encode_tile`'s bytes.
`terrain_test.py` checks that the checked-in file is what this writes.
"""

from pathlib import Path

import numpy as np

import terrainformat as tef

TILE_X = 9650
TILE_Y = 12309
PATH = Path(__file__).parent / "../src/fixtures/terrain-tile.bin"


def fixture_values() -> tef.ElevationArray:
    """A tilted, bumpy plane with a cliff, a block of `NODATA`, and the int16 extremes."""
    r, c = np.indices((tef.SAMPLES, tef.SAMPLES), dtype=np.int64)
    v = 100 + 3 * r - 2 * c + (r * c * 31) % 17
    v = v + np.where(r >= 100, 400, 0)
    v[(r >= 200) & (r <= 220) & (c >= 10) & (c <= 40)] = tef.NODATA
    v[0, 0] = np.iinfo(np.int16).max
    v[5, 7] = -1500
    return v.astype(np.int16)


def main() -> None:
    PATH.write_bytes(tef.encode_tile(TILE_X, TILE_Y, fixture_values()))


if __name__ == "__main__":
    main()
