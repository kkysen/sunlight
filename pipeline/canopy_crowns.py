"""Split the LiDAR's tree canopy into crowns.

Reads each tile's canopy heights (`canopy_raster.py`) and tree-canopy mask (`canopy_cover.py`),
finds each crown's top as the highest point around it within a radius that grows with its height,
and gives every canopy cell to a top by flooding down from the tops (a watershed).
Each crown becomes an ellipsoid of its own area, at its middle, from its lowest returns to its top.
Writes `<out_dir>/<x>_<y>.npy`, one row per crown: longitude, latitude, radius, base, and top in meters. See `TREES.md`.
"""

import argparse
import time
from concurrent.futures import ProcessPoolExecutor, as_completed
from pathlib import Path

import numpy as np
import numpy.typing as npt
from pyproj import Transformer
from scipy import ndimage
from skimage.segmentation import watershed

from canopy_raster import BIN_M, BINS, CELL_FT, CELLS, FT, TILE_FT, replacing
from cities import CITIES, add_city_argument

CELL_M = CELL_FT * FT
# Cells read from the tiles around, 19 m: more than nearly any crown's radius, so a crown on an edge is split the same from both sides.
PAD = 40
MIN_TOP_M = 3.0
# A top is the highest point within this many meters, plus this much per meter of its height.
SPACING_M = 2.0
SPACING_PER_M = 0.12
# Crowns under 1.5 m in radius are over a tenth of them all, with about 1% of their area.
MIN_AREA_M2 = 7.0
# A strip narrower than this many cells (2.4 m) and more than `MAX_STEP_M` over what's beside it isn't a crown:
# mostly a wall seen past the edge of a tree beside it.
STRIP_CELLS = 5
MAX_STEP_M = 5.0
# A crown whose radius is over this many times its height isn't a tree, but a marsh's reeds, or shrubs, around their highest point.
MAX_SPREAD = 1.5
# A crown's base is where this share of its returns lies below.
BASE_SHARE = 0.1

Floats = npt.NDArray[np.float64]
Mosaic = tuple[npt.NDArray[np.float32], npt.NDArray[np.uint8]]


def mosaic(canopy_dir: Path, cover_dir: Path, x: int, y: int) -> Mosaic:
    """The tile's canopy heights in meters (0 where there's no tree) and return histogram, with `PAD` cells around it."""
    size = CELLS + 2 * PAD
    top = np.zeros((size, size), np.float32)
    hist = np.zeros((size, size, BINS), np.uint8)
    for dx in (-1, 0, 1):
        # Rows run south, and tiles are numbered northward.
        for dy in (-1, 0, 1):
            name = f"{x + dx}_{y - dy}"
            if not (canopy_dir / f"{name}.npz").exists() or not (cover_dir / f"{name}.npy").exists():
                continue
            (r_from, r_to), (c_from, c_to) = (
                {-1: (CELLS - PAD, CELLS), 0: (0, CELLS), 1: (0, PAD)}[d] for d in (dy, dx)
            )
            at = np.s_[
                r_from + PAD + dy * CELLS : r_to + PAD + dy * CELLS, c_from + PAD + dx * CELLS : c_to + PAD + dx * CELLS
            ]
            part = np.s_[r_from:r_to, c_from:c_to]
            tree = np.unpackbits(np.load(cover_dir / f"{name}.npy"), axis=1).astype(bool)[part]
            with np.load(canopy_dir / f"{name}.npz") as tile:
                top[at] = np.where(tree, tile["top"][part] / 100, 0)
                hist[at] = np.where(tree[..., None], tile["hist"][part], 0)
    return top, hist


def split(top: npt.NDArray[np.float32], hist: npt.NDArray[np.uint8]) -> Floats:
    """Each crown's row and column (of its middle, in cells), radius, base, and top in meters."""
    # A closing fills the pinholes where every pulse went through.
    heights = ndimage.grey_closing(top, 3)
    wide = ndimage.grey_opening(heights, STRIP_CELLS)
    heights = np.where((wide > 0) & (heights <= wide + MAX_STEP_M), heights, wide)
    canopy = heights > 0
    smooth = ndimage.gaussian_filter(heights, 1.0) * canopy
    peaks = np.argwhere((smooth == ndimage.maximum_filter(smooth, 3)) & (smooth >= MIN_TOP_M))
    peaks = peaks[np.argsort(-smooth[tuple(peaks.T)], kind="stable")]
    taken = np.zeros(top.shape, bool)
    marks = np.zeros(top.shape, np.int32)
    count = 0
    for row, col in peaks:
        if taken[row, col]:
            continue
        count += 1
        marks[row, col] = count
        reach = (SPACING_M + SPACING_PER_M * smooth[row, col]) / CELL_M
        r0, c0 = max(0, int(row - reach)), max(0, int(col - reach))
        rows, cols = np.ogrid[
            r0 : min(top.shape[0], int(row + reach) + 1), c0 : min(top.shape[1], int(col + reach) + 1)
        ]
        taken[r0 : r0 + rows.size, c0 : c0 + cols.size] |= (rows - row) ** 2 + (cols - col) ** 2 <= reach**2
    if count == 0:
        return np.zeros((0, 5))
    crowns = watershed(-smooth, marks, mask=canopy)
    inside = crowns > 0
    label = crowns[inside]
    rows, cols = np.nonzero(inside)
    cells = np.bincount(label, minlength=count + 1)[1:]
    middle_row = np.bincount(label, rows, count + 1)[1:] / cells
    middle_col = np.bincount(label, cols, count + 1)[1:] / cells
    highest = np.zeros(count + 1)
    np.maximum.at(highest, label, heights[inside])
    returns = np.stack([np.bincount(label, hist[..., b][inside], count + 1)[1:] for b in range(BINS)], axis=1)
    share = np.cumsum(returns, axis=1) / np.maximum(returns.sum(axis=1), 1)[:, None]
    # Within its bin, taken as evenly spread.
    b = np.argmax(share >= BASE_SHARE, axis=1)
    each = np.arange(count)
    before = np.where(b > 0, share[each, b - 1], 0)
    base = (b + (BASE_SHARE - before) / np.maximum(share[each, b] - before, 1e-9)) * BIN_M
    top_m = highest[1:]
    area = cells * CELL_M**2
    found = np.column_stack([middle_row, middle_col, np.sqrt(area / np.pi), np.clip(base, 0, top_m - 1), top_m])
    return found[(area >= MIN_AREA_M2) & (found[:, 2] <= MAX_SPREAD * top_m)]


def build(canopy_dir: Path, cover_dir: Path, x: int, y: int, out: Path, epsg: int) -> int:
    """Write one tile's crowns, those whose middle is in it, and return how many."""
    found = split(*mosaic(canopy_dir, cover_dir, x, y))
    row, col = found[:, 0] + 0.5 - PAD, found[:, 1] + 0.5 - PAD
    mine = (row >= 0) & (row < CELLS) & (col >= 0) & (col < CELLS)
    to_lonlat = Transformer.from_crs(epsg, 4326, always_xy=True)
    lon, lat = to_lonlat.transform(x * TILE_FT + col[mine] * CELL_FT, (y + 1) * TILE_FT - row[mine] * CELL_FT)
    np.save(out, np.column_stack([lon, lat, found[mine, 2:]]))
    return int(mine.sum())


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("canopy_dir", type=Path)
    parser.add_argument("cover_dir", type=Path)
    parser.add_argument("out_dir", type=Path)
    parser.add_argument("--workers", type=int, default=4, help="each takes about 1 GB of memory")
    parser.add_argument("--only", help="tiles to build, as `x_y` separated by commas, keeping the others already built (default all)")
    add_city_argument(parser)
    args = parser.parse_args()
    epsg = CITIES[args.city].epsg
    only = None if args.only is None else set(args.only.split(","))
    names = [p.stem for p in sorted(args.cover_dir.glob("*.npy")) if (args.canopy_dir / f"{p.stem}.npz").exists()]
    names = [n for n in names if only is None or n in only]
    started = time.monotonic()
    total = 0
    with replacing(args.out_dir, keep=only is not None) as out_dir, ProcessPoolExecutor(args.workers) as pool:
        jobs = {}
        for name in names:
            x, y = map(int, name.split("_"))
            jobs[pool.submit(build, args.canopy_dir, args.cover_dir, x, y, out_dir / f"{name}.npy", epsg)] = name
        for done, job in enumerate(as_completed(jobs), 1):
            total += job.result()
            if done % 20 == 0 or done == len(names):
                print(f"{done}/{len(names)}: {total} crowns, {time.monotonic() - started:.0f} s", flush=True)


if __name__ == "__main__":
    main()
