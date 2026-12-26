"""Sanity-check built tiles against the manifest and the downloaded source.

1. Decodes every tile and checks it against `manifest.json`:
   header, building count, byte size, content bounds, and total building count.
2. For a few sample tiles, looks up each building's source row by `doitt_id`
   (from `tile_ids.json`) and checks its height
   and that its decoded footprint is within the simplification tolerance
   plus the quantization error of the source footprint (Hausdorff distance).
"""

import argparse
import csv
import json
import random
import sys
from pathlib import Path

import numpy as np
import shapely

import tileformat as tf
from build_tiles import FEET_TO_M, project, signed_area

csv.field_size_limit(sys.maxsize)

# Rounding moves a vertex by at most half a grid step diagonally, about 0.04 m in NYC.
QUANTIZATION_M = 0.75 * tf.GRID_UNITS * tf.meters_per_unit(40.4)


def decoded_geometry(tile: tf.DecodedTile, b: tf.Building) -> shapely.Geometry:
    origin = np.array([tile.x * tf.TILE_UNITS, tile.y * tf.TILE_UNITS])
    polygons = [
        shapely.Polygon(rings[0] + origin, [ring + origin for ring in rings[1:]]) for rings in b.polygons
    ]
    return shapely.MultiPolygon(polygons)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("raw_dir", type=Path)
    parser.add_argument("out_dir", type=Path)
    parser.add_argument("debug_dir", type=Path)
    parser.add_argument("--samples", type=int, default=8)
    args = parser.parse_args()

    manifest = json.loads((args.out_dir / "manifest.json").read_text())
    tile_ids: dict[str, list[int]] = json.loads((args.debug_dir / "tile_ids.json").read_text())
    stats = json.loads((args.debug_dir / "stats.json").read_text())

    total = 0
    bad_orientation = 0
    decoded: dict[str, tf.DecodedTile] = {}
    for entry in manifest["tiles"]:
        key = f"{entry['x']}/{entry['y']}"
        data = (args.out_dir / str(manifest["tileZoom"]) / f"{key}.bin").read_bytes()
        tile = tf.decode_tile(data)
        assert (tile.z, tile.x, tile.y) == (manifest["tileZoom"], entry["x"], entry["y"]), key
        assert len(tile.buildings) == entry["buildings"] == len(tile_ids[key]), key
        assert len(data) == entry["bytes"], key
        allc = np.vstack([r for b in tile.buildings for p in b.polygons for r in p])
        assert allc.min(axis=0).tolist() == [entry["minX"], entry["minY"]], key
        assert allc.max(axis=0).tolist() == [entry["maxX"], entry["maxY"]], key
        for b in tile.buildings:
            for rings in b.polygons:
                bad_orientation += signed_area(rings[0]) >= 0
                bad_orientation += sum(signed_area(r) <= 0 for r in rings[1:])
            # Each building lies in the tile containing its bounding box center.
            bc = np.vstack([r for p in b.polygons for r in p])
            center = (bc.min(axis=0) + bc.max(axis=0)) // 2
            assert np.all((0 <= center) & (center < tf.TILE_UNITS)), key
        total += len(tile.buildings)
        decoded[key] = tile
    assert total == manifest["buildings"] == stats["kept"], (total, manifest["buildings"], stats["kept"])
    print(f"decoded {len(decoded)} tiles, {total} buildings: matches manifest and build stats")
    print(f"rings with wrong orientation: {bad_orientation}")

    by_size = sorted(manifest["tiles"], key=lambda e: e["bytes"])
    rng = random.Random(0)
    picks = [by_size[-1], by_size[len(by_size) // 2], by_size[0]]
    picks += rng.sample(by_size, max(0, args.samples - len(picks)))
    sample_keys = [f"{e['x']}/{e['y']}" for e in picks]
    wanted = {i for k in sample_keys for i in tile_ids[k]}

    source: dict[int, tuple[float, str]] = {}
    for page in sorted(args.raw_dir.glob("page-*.csv")):
        with page.open(newline="", encoding="utf-8") as f:
            for row in csv.DictReader(f):
                doitt_id = int(row["doitt_id"])
                if doitt_id in wanted:
                    source[doitt_id] = (float(row["height_roof"]), row["the_geom"])
    assert len(source) == len(wanted), "some sampled buildings are missing from the source"

    bound_m = manifest["simplifyM"] + QUANTIZATION_M
    for key in sample_keys:
        tile = decoded[key]
        mpu = tf.meters_per_unit(float(tf.units_to_lonlat(np.array([0.0]), np.array([(tile.y + 0.5) * tf.TILE_UNITS]))[1][0]))
        worst_m = 0.0
        worst_height_m = 0.0
        for doitt_id, b in zip(tile_ids[key], tile.buildings):
            height_ft, wkt = source[doitt_id]
            worst_height_m = max(worst_height_m, abs(b.height_dm / 10 - height_ft * FEET_TO_M))
            src = shapely.transform(shapely.from_wkt(wkt), project)
            worst_m = max(worst_m, shapely.hausdorff_distance(src, decoded_geometry(tile, b)) * mpu)
        status = "ok" if worst_m <= bound_m and worst_height_m <= 0.05 + 1e-9 else "FAIL"
        print(
            f"tile {key}: {len(tile.buildings)} buildings, "
            f"max footprint deviation {worst_m:.3f} m (bound {bound_m:.3f}), "
            f"max height error {worst_height_m:.3f} m: {status}"
        )

    key = sample_keys[1]
    tile = decoded[key]
    doitt_id = tile_ids[key][0]
    b = tile.buildings[0]
    origin = np.array([tile.x * tf.TILE_UNITS, tile.y * tf.TILE_UNITS])
    ring = b.polygons[0][0] + origin
    lon, lat = tf.units_to_lonlat(ring[:, 0].astype(np.float64), ring[:, 1].astype(np.float64))
    src = shapely.get_coordinates(shapely.from_wkt(source[doitt_id][1]))
    print(f"sample building doitt_id {doitt_id} in tile {key}: height {b.height_dm / 10} m (source {source[doitt_id][0]} ft)")
    for i in range(min(4, len(lon))):
        nearest = src[np.argmin(np.hypot(src[:, 0] - lon[i], src[:, 1] - lat[i]))]
        print(f"  decoded ({lon[i]:.7f}, {lat[i]:.7f})  nearest source vertex ({nearest[0]:.7f}, {nearest[1]:.7f})")


if __name__ == "__main__":
    main()
