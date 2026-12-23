"""Turn NYC's 2017 land cover raster into one tree-canopy mask per LiDAR tile.

Streams `Land_Cover.zip` (NYC Open Data `he6d-2qns`, 98 GB unpacked, 6 in pixels) from its north edge down, without unpacking it,
and writes `<out_dir>/<x>_<y>.npy` for each 2,500 ft tile with any canopy:
the "Tree Canopy" class at the middle of each cell of `canopy_raster.py`'s grid, bits packed along the rows. See `TREES.md`.
"""

import argparse
import time
from pathlib import Path

import numpy as np
import rasterio
from rasterio.windows import Window

from canopy_raster import CELL_FT, CELLS, TILE_FT

RASTER = "Land_Cover/NYC_2017_LiDAR_LandCover.img"
TREE_CANOPY = 1
# The file's blocks are 64 rows high; reading whole ones, in order, inflates the zip only once.
STRIP_ROWS = 512


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("zip_path", type=Path, help="Land_Cover.zip")
    parser.add_argument("out_dir", type=Path)
    args = parser.parse_args()
    args.out_dir.mkdir(parents=True, exist_ok=True)
    started = time.monotonic()
    with rasterio.open(f"/vsizip/{args.zip_path.resolve()}/{RASTER}") as source:
        if source.crs.to_epsg() != 2263:
            raise ValueError(f"expected EPSG:2263, got {source.crs}")
        left, bottom, right, top = source.bounds
        pixel_ft = source.res[0]
        first_x, last_x = int(left // TILE_FT), int(right // TILE_FT)
        first_y, last_y = int(bottom // TILE_FT), int(top // TILE_FT)
        # The middle of each cell, as a pixel of the source: rows count from the top of the northmost tile.
        cols = ((np.arange((last_x - first_x + 1) * CELLS) + 0.5) * CELL_FT + first_x * TILE_FT - left) / pixel_ft
        rows = (top - (last_y + 1) * TILE_FT + (np.arange((last_y - first_y + 1) * CELLS) + 0.5) * CELL_FT) / pixel_ft
        cols, rows = np.floor(cols).astype(np.int64), np.floor(rows).astype(np.int64)
        in_cols = (cols >= 0) & (cols < source.width)
        band = np.zeros((CELLS, len(cols)), bool)
        written = 0

        def finish(tile_row: int) -> int:
            """Write the masks of one row of tiles, and clear it."""
            count = 0
            for i in range(last_x - first_x + 1):
                mask = band[:, i * CELLS : (i + 1) * CELLS]
                if mask.any():
                    np.save(args.out_dir / f"{first_x + i}_{last_y - tile_row}.npy", np.packbits(mask, axis=1))
                    count += 1
            band[:] = False
            return count

        tile_row = 0
        for start in range(0, source.height, STRIP_ROWS):
            height = min(STRIP_ROWS, source.height - start)
            strip = source.read(1, window=Window(0, start, source.width, height))
            for cell_row in np.nonzero((rows >= start) & (rows < start + height))[0]:
                if cell_row // CELLS != tile_row:
                    written += finish(tile_row)
                    tile_row = int(cell_row // CELLS)
                    print(f"row {tile_row}: {written} tiles, {time.monotonic() - started:.0f} s", flush=True)
                band[cell_row % CELLS, in_cols] = strip[rows[cell_row] - start, cols[in_cols]] == TREE_CANOPY
        written += finish(tile_row)
    print(f"{written} tiles, {time.monotonic() - started:.0f} s")


if __name__ == "__main__":
    main()
