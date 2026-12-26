"""Turn NYC's 2017 LiDAR point cloud into one small canopy raster per LAZ tile.

Reads `TopoBathymetric_Classified_LAZ.zip` in place (its LAZ files are stored uncompressed)
and writes `<out_dir>/<x>_<y>.npz` for each 2,500 ft tile, `x` and `y` its southwest corner in units of 2,500 ft
(EPSG:2263, US survey feet), row 0 on the north edge:

- `top`: the highest return above the ground in each cell, in centimeters, 0 for none over `MIN_HEIGHT_M`,
- `hist`: how many returns each cell has in each 2 m of height, for the crowns' bases.

Tiles already written are skipped, so a stopped run resumes. See `TREES.md`.
"""

import argparse
import io
import os
import re
import shutil
import time
import zipfile
from collections.abc import Iterator
from concurrent.futures import ProcessPoolExecutor, as_completed
from contextlib import contextmanager
from pathlib import Path

import laspy
import numpy as np
import numpy.typing as npt
from scipy import ndimage

FT = 1200 / 3937
TILE_FT = 2500
# 1.5625 ft (0.476 m) cells, which fit a tile exactly.
CELLS = 1600
CELL_FT = TILE_FT / CELLS
# Lower things are mostly cars, fences, and shrubs.
MIN_HEIGHT_M = 2.0
# NYC's tallest trees are about 40 m; anything higher is a building, a crane, or a bird.
MAX_HEIGHT_M = 45.0
BIN_M = 2.0
BINS = 23
UNCLASSIFIED = 1
GROUND = 2

Floats = npt.NDArray[np.float64]


@contextmanager
def replacing(out_dir: Path, keep: bool = False) -> Iterator[Path]:
    """A new directory that takes the place of `out_dir` once all of it is written, so no stopped or earlier run's tiles are left in it.

    With `keep`, it starts with a copy of what `out_dir` has, for a run that rebuilds only some tiles.
    """
    partial = out_dir.with_name(f"{out_dir.name}.part")
    shutil.rmtree(partial, ignore_errors=True)
    if keep and out_dir.exists():
        shutil.copytree(out_dir, partial)
    else:
        partial.mkdir(parents=True)
    yield partial
    shutil.rmtree(out_dir, ignore_errors=True)
    partial.rename(out_dir)


def ground_heights(cell: npt.NDArray[np.int64], z: npt.NDArray[np.float64]) -> npt.NDArray[np.float64]:
    """The mean ground return in each cell, filled from the nearest cell that has one, then smoothed over 5 cells."""
    count = np.bincount(cell, minlength=CELLS * CELLS).reshape(CELLS, CELLS)
    total = np.bincount(cell, z, CELLS * CELLS).reshape(CELLS, CELLS)
    mean = total / np.maximum(count, 1)
    nearest = ndimage.distance_transform_edt(count == 0, return_distances=False, return_indices=True)
    return ndimage.uniform_filter(mean[tuple(nearest)], 5)


def rasterize(zip_path: Path, member: str, tile_x: int, tile_y: int, out: Path) -> int:
    """Write one tile's rasters and return its count of returns over `MIN_HEIGHT_M`."""
    with zipfile.ZipFile(zip_path) as archive:
        data = archive.read(member)
    las = laspy.read(io.BytesIO(data), laz_backend=laspy.LazBackend.Lazrs)
    kind = np.asarray(las.classification)
    x = np.asarray(las.x) - tile_x * TILE_FT
    y = np.asarray(las.y) - tile_y * TILE_FT
    top, hist = heights_above_ground(x, y, np.asarray(las.z) * FT, kind)
    save(out, top, hist)
    return int(hist.sum())


def heights_above_ground(x: Floats, y: Floats, z: Floats, kind: npt.NDArray[np.uint8]) -> tuple[Floats, npt.NDArray[np.uint8]]:
    """One tile's `top`, in meters, and `hist`, from its returns: `x` and `y` in feet from its southwest corner, `z` in meters."""
    keep = ((kind == UNCLASSIFIED) | (kind == GROUND)) & (x >= 0) & (x < TILE_FT) & (y > 0) & (y <= TILE_FT)
    x, y, z, kind = x[keep], y[keep], z[keep], kind[keep]
    cell = np.floor((TILE_FT - y) / CELL_FT).astype(np.int64) * CELLS + np.floor(x / CELL_FT).astype(np.int64)
    top = np.zeros(CELLS * CELLS, np.float64)
    hist = np.zeros((CELLS * CELLS, BINS), np.uint8)
    on_ground = kind == GROUND
    if on_ground.any():
        ground = ground_heights(cell[on_ground], z[on_ground]).reshape(-1)
        cell, z = cell[~on_ground], z[~on_ground]
        height = z - ground[cell]
        tall = (height > MIN_HEIGHT_M) & (height < MAX_HEIGHT_M)
        cell, height = cell[tall], height[tall]
        np.maximum.at(top, cell, height)
        # Sorted rather than counted in place: a 64-bit count of every bin takes 470 MB, nearly all of it zeros.
        found, counts = np.unique((cell * BINS + (height / BIN_M).astype(np.int64)).astype(np.int32), return_counts=True)
        hist.reshape(-1)[found] = np.minimum(counts, 255)
    return top.reshape(CELLS, CELLS), hist.reshape(CELLS, CELLS, BINS)


def save(out: Path, top: Floats, hist: npt.NDArray[np.uint8]) -> None:
    partial = out.with_suffix(".part")
    with partial.open("wb") as f:
        # What `np.savez_compressed` writes, but at the fastest level: `hist` is nearly all zeros, and that took most of a tile's time.
        with zipfile.ZipFile(f, "w", zipfile.ZIP_DEFLATED, compresslevel=1) as archive:
            for name, array in (("top", np.rint(top * 100).astype(np.uint16)), ("hist", hist)):
                with archive.open(f"{name}.npy", "w", force_zip64=True) as member:
                    np.lib.format.write_array(member, array, allow_pickle=False)
    os.replace(partial, out)


def members(zip_path: Path) -> dict[tuple[int, int], str]:
    """Each LAZ file by its tile, from the bounds in its header."""
    found: dict[tuple[int, int], str] = {}
    with zipfile.ZipFile(zip_path) as archive:
        for info in archive.infolist():
            if not info.filename.endswith(".laz"):
                continue
            with archive.open(info) as f:
                header = np.frombuffer(f.read(227)[179:227], "<f8")
            max_x, min_x, max_y, min_y = header[:4]
            key = (int((min_x + max_x) / 2 // TILE_FT), int((min_y + max_y) / 2 // TILE_FT))
            if key in found:
                raise ValueError(f"{info.filename} and {found[key]} cover the same tile {key}")
            found[key] = info.filename
    return found


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("zip_path", type=Path, help="TopoBathymetric_Classified_LAZ.zip")
    parser.add_argument("out_dir", type=Path)
    parser.add_argument("--workers", type=int, default=3, help="each takes up to about 2 GB of memory")
    parser.add_argument("--only", help="tiles to build, as `x_y` separated by commas (default all)")
    args = parser.parse_args()
    args.out_dir.mkdir(parents=True, exist_ok=True)
    only = None if args.only is None else set(re.split(",", args.only))
    todo = [
        (key, member)
        for key, member in sorted(members(args.zip_path).items())
        if (only is None or f"{key[0]}_{key[1]}" in only) and not (args.out_dir / f"{key[0]}_{key[1]}.npz").exists()
    ]
    started = time.monotonic()
    with ProcessPoolExecutor(args.workers) as pool:
        jobs = {
            pool.submit(rasterize, args.zip_path, member, *key, args.out_dir / f"{key[0]}_{key[1]}.npz"): key
            for key, member in todo
        }
        for done, job in enumerate(as_completed(jobs), 1):
            x, y = jobs[job]
            print(f"{done}/{len(todo)} {x}_{y}: {job.result()} returns, {time.monotonic() - started:.0f} s", flush=True)


if __name__ == "__main__":
    main()
