"""Turn a city's downloaded building footprint pages into `SLB1` tiles and a manifest.

Reads the `page-NNNN.csv` files written by `download.py` (or `philly_download.py`) one page at a time,
cleans heights, projects and quantizes footprints,
assigns each building to the zoom-15 tile containing the center of its bounding box,
and writes `<out>/15/<x>/<y>.bin` plus `<out>/manifest.json`.
Also writes `<debug>/tile_ids.json` (each tile's `doitt_id`s in tile order)
and `<debug>/stats.json`, which `check_tiles.py` uses and which are not served.
"""

import argparse
import collections
import csv
import json
import math
import shutil
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import shapely

import tileformat as tf
from cities import CITIES, add_city_argument

csv.field_size_limit(sys.maxsize)

FEET_TO_M = 0.3048
# Taller than any roof in NYC: the tallest roofs are about 472 m (Central Park Tower)
# and 417 m (One World Trade Center, whose 541 m spire is not a roof).
MAX_PLAUSIBLE_HEIGHT_FT = 1600.0
PLACEHOLDER_FEATURE_CODE = "1003"


@dataclass
class Counts:
    rows: int = 0
    kept: int = 0
    dropped: collections.Counter[str] = field(default_factory=collections.Counter)
    invalid_source_geometry: int = 0
    multipolygons: int = 0
    polygons_with_holes: int = 0
    source_vertices: int = 0
    output_vertices: int = 0
    feature_codes: collections.Counter[str] = field(default_factory=collections.Counter)


def project(coords: tf.FloatArray) -> tf.FloatArray:
    x, y = tf.lonlat_to_units(coords[:, 0], coords[:, 1])
    return np.column_stack([x, y])


def quantize_ring(ring: shapely.LinearRing) -> tf.IntArray | None:
    """Round a ring to integer units, unclosed, without repeated vertices; None if degenerate."""
    q = np.rint(shapely.get_coordinates(ring)).astype(np.int64)[:-1]
    keep = np.any(q != np.roll(q, 1, axis=0), axis=1)
    q = q[keep]
    if len(q) < 3:
        return None
    return q


def signed_area(ring: tf.IntArray) -> float:
    """Shoelace sum in tile coordinates (x east, y south); negative means counterclockwise on a north-up map."""
    x = ring[:, 0].astype(np.float64)
    y = ring[:, 1].astype(np.float64)
    return float(np.dot(x, np.roll(y, -1)) - np.dot(np.roll(x, -1), y)) / 2.0


def oriented(ring: tf.IntArray, exterior: bool) -> tf.IntArray:
    """Exteriors counterclockwise on a north-up map (negative shoelace sum here), holes clockwise."""
    negative = signed_area(ring) < 0
    return ring if negative == exterior else ring[::-1]


def building_polygons(geom: shapely.Geometry, counts: Counts) -> list[tf.Polygon]:
    polygons: list[tf.Polygon] = []
    parts = shapely.get_parts(geom)
    if len(parts) > 1:
        counts.multipolygons += 1
    for part in parts:
        exterior = quantize_ring(part.exterior)
        if exterior is None:
            continue
        rings = [oriented(exterior, True)]
        for interior in part.interiors:
            hole = quantize_ring(interior)
            if hole is not None:
                rings.append(oriented(hole, False))
        if len(rings) > 1:
            counts.polygons_with_holes += 1
        polygons.append(rings)
    return polygons


def morton(x: int, y: int) -> int:
    key = 0
    for bit in range(16):
        key |= ((x >> bit) & 1) << (2 * bit) | ((y >> bit) & 1) << (2 * bit + 1)
    return key


TileEntry = tuple[int, int, tf.Building]  # (morton key, doitt_id, building)


def process_page(
    path: Path,
    tolerance_units: float,
    tiles: dict[tuple[int, int], list[TileEntry]],
    counts: Counts,
    heights_ft: list[float],
) -> None:
    with path.open(newline="", encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    counts.rows += len(rows)
    candidates: list[tuple[int, int, str]] = []  # (doitt_id, height_dm, wkt)
    for row in rows:
        counts.feature_codes[row["feature_code"]] += 1
        raw = row["height_roof"].strip()
        if row["feature_code"] == PLACEHOLDER_FEATURE_CODE:
            counts.dropped["placeholder_feature_code_1003"] += 1
            continue
        if not row["the_geom"]:
            counts.dropped["no_geometry"] += 1
            continue
        if raw == "":
            counts.dropped["height_missing"] += 1
            continue
        height_ft = float(raw)
        if height_ft == 0:
            counts.dropped["height_zero"] += 1
            continue
        if height_ft < 0:
            counts.dropped["height_negative"] += 1
            continue
        if height_ft > MAX_PLAUSIBLE_HEIGHT_FT:
            counts.dropped["height_over_1600_ft"] += 1
            continue
        heights_ft.append(height_ft)
        height_dm = max(1, round(height_ft * FEET_TO_M * 10))
        candidates.append((int(row["doitt_id"]), height_dm, row["the_geom"]))

    geoms = shapely.from_wkt(np.array([c[2] for c in candidates], dtype=object))
    counts.invalid_source_geometry += int(np.count_nonzero(~shapely.is_valid(geoms)))
    counts.source_vertices += int(shapely.get_num_coordinates(geoms).sum())
    geoms = shapely.transform(geoms, project)
    if tolerance_units > 0:
        geoms = shapely.simplify(geoms, tolerance_units, preserve_topology=True)

    for (doitt_id, height_dm, _), geom in zip(candidates, geoms):
        polygons = building_polygons(geom, counts)
        if not polygons:
            counts.dropped["degenerate_after_quantizing"] += 1
            continue
        allc = np.vstack([ring for polygon in polygons for ring in polygon])
        counts.output_vertices += len(allc)
        lo = allc.min(axis=0)
        hi = allc.max(axis=0)
        cx = int(lo[0] + hi[0]) // 2
        cy = int(lo[1] + hi[1]) // 2
        tx = cx // tf.TILE_UNITS
        ty = cy // tf.TILE_UNITS
        key = morton(cx - tx * tf.TILE_UNITS, cy - ty * tf.TILE_UNITS)
        tiles.setdefault((tx, ty), []).append((key, doitt_id, tf.Building(height_dm, polygons)))
        counts.kept += 1


def tile_center_lat(tx: int, ty: int) -> float:
    _, lat = tf.units_to_lonlat(
        np.array([(tx + 0.5) * tf.TILE_UNITS]), np.array([(ty + 0.5) * tf.TILE_UNITS])
    )
    return float(lat[0])


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("raw_dir", type=Path, help="directory of `page-NNNN.csv` files")
    parser.add_argument("out_dir", type=Path, help="tile output directory (served)")
    parser.add_argument("debug_dir", type=Path, help="directory for `tile_ids.json` and `stats.json`")
    parser.add_argument(
        "--simplify-m",
        type=float,
        default=0.1,
        help="Douglas-Peucker tolerance in ground meters (0 disables), default 0.1",
    )
    add_city_argument(parser)
    args = parser.parse_args()
    city = CITIES[args.city]

    tolerance_units = args.simplify_m / tf.meters_per_unit(city.lat)
    tiles: dict[tuple[int, int], list[TileEntry]] = {}
    counts = Counts()
    heights_ft: list[float] = []
    started = time.monotonic()
    for page in sorted(args.raw_dir.glob("page-*.csv")):
        process_page(page, tolerance_units, tiles, counts, heights_ft)
        print(f"{page.name}: {counts.kept} kept, {len(tiles)} tiles, {time.monotonic() - started:.0f} s", flush=True)

    tile_dir = args.out_dir / str(tf.TILE_ZOOM)
    # Drop tiles from an earlier build that this one no longer has.
    shutil.rmtree(tile_dir, ignore_errors=True)
    manifest_tiles: list[dict[str, int]] = []
    tile_ids: dict[str, list[int]] = {}
    max_overhang_m = 0.0
    max_height_dm = 0
    for (tx, ty) in sorted(tiles):
        entries = sorted(tiles[(tx, ty)], key=lambda e: (e[0], e[1]))
        buildings = [e[2] for e in entries]
        data = tf.encode_tile(tx, ty, buildings)
        path = tile_dir / str(tx) / f"{ty}.bin"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)

        origin = np.array([tx * tf.TILE_UNITS, ty * tf.TILE_UNITS], dtype=np.int64)
        allc = np.vstack([ring for b in buildings for polygon in b.polygons for ring in polygon]) - origin
        lo = allc.min(axis=0)
        hi = allc.max(axis=0)
        overhang_units = max(0, -int(lo[0]), -int(lo[1]), int(hi[0]) - tf.TILE_UNITS, int(hi[1]) - tf.TILE_UNITS)
        max_overhang_m = max(max_overhang_m, overhang_units * tf.meters_per_unit(tile_center_lat(tx, ty)))
        max_height_dm = max(max_height_dm, max(b.height_dm for b in buildings))
        manifest_tiles.append(
            {
                "x": tx,
                "y": ty,
                "buildings": len(buildings),
                "bytes": len(data),
                "minX": int(lo[0]),
                "minY": int(lo[1]),
                "maxX": int(hi[0]),
                "maxY": int(hi[1]),
            }
        )
        tile_ids[f"{tx}/{ty}"] = [e[1] for e in entries]

    manifest = {
        "format": "SLB1",
        "tileZoom": tf.TILE_ZOOM,
        "coordZoom": tf.COORD_ZOOM,
        "source": {
            "dataset": city.buildings[0],
            "url": city.buildings[1],
            "built": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        },
        "simplifyM": args.simplify_m,
        "buildings": counts.kept,
        "maxHeightM": max_height_dm / 10,
        "maxOverhangM": math.ceil(max_overhang_m),
        "tiles": manifest_tiles,
    }
    args.out_dir.mkdir(parents=True, exist_ok=True)
    (args.out_dir / "manifest.json").write_text(json.dumps(manifest, separators=(",", ":")) + "\n")

    args.debug_dir.mkdir(parents=True, exist_ok=True)
    (args.debug_dir / "tile_ids.json").write_text(json.dumps(tile_ids))
    hs = np.sort(np.array(heights_ft))
    stats = {
        "rows": counts.rows,
        "kept": counts.kept,
        "dropped": dict(counts.dropped),
        "feature_codes": dict(sorted(counts.feature_codes.items())),
        "invalid_source_geometry": counts.invalid_source_geometry,
        "multipolygons": counts.multipolygons,
        "polygons_with_holes": counts.polygons_with_holes,
        "source_vertices": counts.source_vertices,
        "output_vertices": counts.output_vertices,
        "kept_height_ft_quantiles": {
            str(q): float(hs[min(len(hs) - 1, int(q * len(hs)))]) for q in (0, 0.001, 0.01, 0.5, 0.99, 0.999, 1)
        },
        "kept_height_under_8_ft": int(np.count_nonzero(hs < 8)),
        "tiles": len(manifest_tiles),
        "max_overhang_m": max_overhang_m,
    }
    (args.debug_dir / "stats.json").write_text(json.dumps(stats, indent=2) + "\n")
    print(json.dumps(stats, indent=2))


if __name__ == "__main__":
    main()
