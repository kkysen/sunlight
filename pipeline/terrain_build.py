"""Build `SLE1` terrain tiles from the rasters `terrain_download.py` fetched (or `philly_terrain.py` wrote).

Each sample is the mean of the valid pixels in its `OVERSAMPLE` x `OVERSAMPLE` box,
a cell-sized square centered on the sample, in decimeters;
a box with no valid pixels is `NODATA`, and a tile with no data at all is left out.
Writes `<out_dir>/15/<x>/<y>.bin`, `<out_dir>/manifest.json`, and `<debug_dir>/stats.json`.
See `TERRAIN.md`.
"""

import argparse
import json
import shutil
import time
from pathlib import Path

import numpy as np
import numpy.typing as npt

import terrain_download as td
import terrainformat as tef
import tileformat as tf
from cities import CITIES, add_city_argument


def read_raster(data: bytes, oversample: int) -> tuple[npt.NDArray[np.float32], npt.NDArray[np.bool_]]:
    """Split a `bsq` response into its (side, side) values and valid mask."""
    side = td.raster_side(oversample)
    if len(data) != td.response_bytes(side):
        raise ValueError(f"{len(data)} bytes is not a {side}x{side} bsq raster")
    values = np.frombuffer(data, dtype="<f4", count=side * side).reshape(side, side)
    bits = np.frombuffer(data, dtype=np.uint8, offset=side * side * 4)
    valid = np.unpackbits(bits, bitorder="big")[: side * side].reshape(side, side).astype(bool)
    return values, valid


def box_means(values: npt.NDArray[np.float32], valid: npt.NDArray[np.bool_], oversample: int) -> tef.ElevationArray:
    """Average each sample's box of valid pixels into decimeters, `NODATA` where none are valid."""
    shape = (tef.SAMPLES, oversample, tef.SAMPLES, oversample)
    v = np.where(valid, values.astype(np.float64), 0.0).reshape(shape).sum(axis=(1, 3))
    n = valid.reshape(shape).sum(axis=(1, 3))
    with np.errstate(invalid="ignore", divide="ignore"):
        dm = np.round(v / n * 10)
    out = np.where(n > 0, dm, tef.NODATA)
    if out.max() > np.iinfo(np.int16).max or out.min() < tef.NODATA:
        raise ValueError("elevation out of int16 decimeters")
    return out.astype(np.int16)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("raw_dir", type=Path, help="`terrain_download.py`'s output directory")
    parser.add_argument("out_dir", type=Path, help="tile output directory (served)")
    parser.add_argument("debug_dir", type=Path, help="directory for `stats.json`")
    add_city_argument(parser)
    args = parser.parse_args()
    city = CITIES[args.city]

    listing = json.loads((args.raw_dir / "tiles.json").read_text())
    oversample: int = listing["oversample"]
    tiles: list[tuple[int, int]] = [(x, y) for x, y in listing["tiles"]]
    tile_dir = args.out_dir / str(tf.TILE_ZOOM)
    # Drop tiles from an earlier build that this one no longer has.
    shutil.rmtree(tile_dir, ignore_errors=True)
    started = time.monotonic()
    manifest_tiles: list[dict[str, int]] = []
    built: dict[tuple[int, int], tef.ElevationArray] = {}
    empty: list[tuple[int, int]] = []
    nodata_samples = 0
    masked_nonzero = 0
    for i, (tx, ty) in enumerate(tiles):
        values, valid = read_raster(td.raster_path(args.raw_dir, tx, ty).read_bytes(), oversample)
        # The server fills pixels outside its coverage with 0; anything else would mean the mask was misread.
        masked_nonzero += int(np.count_nonzero(values[~valid]))
        samples = box_means(values, valid, oversample)
        has_data = samples != tef.NODATA
        if not has_data.any():
            empty.append((tx, ty))
            continue
        data = tef.encode_tile(tx, ty, samples)
        path = tile_dir / str(tx) / f"{ty}.bin"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        built[(tx, ty)] = samples
        nodata = int((~has_data).sum())
        nodata_samples += nodata
        manifest_tiles.append(
            {
                "x": tx,
                "y": ty,
                "bytes": len(data),
                "minDm": int(samples[has_data].min()),
                "maxDm": int(samples[has_data].max()),
                "noData": nodata,
            }
        )
        if (i + 1) % 100 == 0:
            print(f"{i + 1}/{len(tiles)} in {time.monotonic() - started:.0f} s", flush=True)

    # Neighbors share an edge row or column, fetched in separate requests; they should agree.
    edge_diffs: list[int] = []
    for (tx, ty), samples in built.items():
        east = built.get((tx + 1, ty))
        south = built.get((tx, ty + 1))
        for mine, theirs in (
            (samples[:, -1], None if east is None else east[:, 0]),
            (samples[-1, :], None if south is None else south[0, :]),
        ):
            if theirs is None:
                continue
            both = (mine != tef.NODATA) & (theirs != tef.NODATA)
            if both.any():
                edge_diffs.append(int(np.abs(mine[both].astype(np.int32) - theirs[both]).max()))

    if not manifest_tiles:
        raise RuntimeError("no tile has any data; check the raw rasters in the raw directory")
    all_min = min(t["minDm"] for t in manifest_tiles)
    all_max = max(t["maxDm"] for t in manifest_tiles)
    manifest = {
        "format": "SLE1",
        "tileZoom": tf.TILE_ZOOM,
        "coordZoom": tf.COORD_ZOOM,
        "cells": tef.CELLS,
        "noData": tef.NODATA,
        "source": {
            "dataset": city.terrain[0],
            "url": city.terrain[1],
            "datum": "NAVD88",
            "oversample": oversample,
            "built": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        },
        "minM": all_min / 10,
        "maxM": all_max / 10,
        "tiles": manifest_tiles,
    }
    args.out_dir.mkdir(parents=True, exist_ok=True)
    (args.out_dir / "manifest.json").write_text(json.dumps(manifest, separators=(",", ":")) + "\n")

    stats = {
        "rasters": len(tiles),
        "tiles": len(manifest_tiles),
        "empty_tiles_dropped": [list(t) for t in empty],
        "tiles_with_nodata": sum(1 for t in manifest_tiles if t["noData"]),
        "nodata_samples": nodata_samples,
        "masked_pixels_not_zero": masked_nonzero,
        "min_m": all_min / 10,
        "max_m": all_max / 10,
        "shared_edges": len(edge_diffs),
        "shared_edge_max_diff_dm": max(edge_diffs, default=0),
        "shared_edges_differing": sum(1 for d in edge_diffs if d),
        "seconds": round(time.monotonic() - started),
    }
    args.debug_dir.mkdir(parents=True, exist_ok=True)
    (args.debug_dir / "stats.json").write_text(json.dumps(stats, indent=2) + "\n")
    print(json.dumps(stats, indent=2))


if __name__ == "__main__":
    main()
