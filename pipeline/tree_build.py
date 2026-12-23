"""Build `SLT1` street-tree tiles from Forestry Tree Points CSV pages (`tree_download.py`).

Each tree becomes a crown (radius, base, and top, from `tree_crown.py`)
at its trunk, in the zoom-15 tile holding the trunk, Morton-ordered within the tile.
Writes `<out_dir>/15/<x>/<y>.bin`, `<out_dir>/manifest.json`, and `<debug_dir>/stats.json`.
See `TREES.md`.
"""

import argparse
import collections
import csv
import json
import math
import shutil
import time
from pathlib import Path

import numpy as np

import tileformat as tf
import treeformat as trf
from build_tiles import morton, tile_center_lat
from tree_crown import crown, species_for

# Over 100 inches (2.5 m) of trunk: no NYC street tree is that wide,
# and the 0.1% of rows above 51 inches end in values like 244, 830, and 2,427, which are entry errors.
MAX_DBH_IN = 100

# A tree with what orders it in its tile: its trunk's Morton code, then its ID.
KeyedTree = tuple[int, int, trf.Tree]

# The street trees' source, in the manifest.
INVENTORY = {
    "dataset": "NYC Parks Forestry Tree Points (hn5i-inap)",
    "url": "https://data.cityofnewyork.us/d/hn5i-inap",
}


def quantiles(a: np.ndarray) -> dict[str, float]:
    return {str(q): float(a[min(len(a) - 1, int(q * len(a)))]) for q in (0, 0.1, 0.5, 0.9, 0.99, 1)}


def write_tiles(out_dir: Path, tiles: dict[tuple[int, int], list[KeyedTree]], source: dict[str, str]) -> dict[str, object]:
    """Write each tile's trees in order of their keys, and the manifest; returns the crowns' sizes for `stats.json`."""
    tile_dir = out_dir / str(tf.TILE_ZOOM)
    # Drop tiles from an earlier build that this one no longer has.
    shutil.rmtree(tile_dir, ignore_errors=True)
    manifest_tiles: list[dict[str, int]] = []
    max_top_dm = 0
    max_radius_dm = 0
    radii: list[int] = []
    tops: list[int] = []
    for tx, ty in sorted(tiles):
        trees = [e[2] for e in sorted(tiles[(tx, ty)], key=lambda e: (e[0], e[1]))]
        data = trf.encode_tile(tx, ty, trees)
        path = tile_dir / str(tx) / f"{ty}.bin"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        # Content bounds cover every crown, not just the trunks.
        per_m = 1 / tf.meters_per_unit(tile_center_lat(tx, ty))
        ox = tx * tf.TILE_UNITS
        oy = ty * tf.TILE_UNITS
        lo_x = min(t.x - ox - math.ceil(t.radius_dm / 10 * per_m) for t in trees)
        lo_y = min(t.y - oy - math.ceil(t.radius_dm / 10 * per_m) for t in trees)
        hi_x = max(t.x - ox + math.ceil(t.radius_dm / 10 * per_m) for t in trees)
        hi_y = max(t.y - oy + math.ceil(t.radius_dm / 10 * per_m) for t in trees)
        max_top_dm = max(max_top_dm, max(t.base_dm + t.crown_dm for t in trees))
        max_radius_dm = max(max_radius_dm, max(t.radius_dm for t in trees))
        radii += [t.radius_dm for t in trees]
        tops += [t.base_dm + t.crown_dm for t in trees]
        manifest_tiles.append(
            {
                "x": tx,
                "y": ty,
                "trees": len(trees),
                "bytes": len(data),
                "minX": lo_x,
                "minY": lo_y,
                "maxX": hi_x,
                "maxY": hi_y,
            }
        )

    manifest = {
        "format": "SLT1",
        "tileZoom": tf.TILE_ZOOM,
        "coordZoom": tf.COORD_ZOOM,
        "source": {**source, "built": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())},
        "trees": len(radii),
        "maxTopM": max_top_dm / 10,
        "maxRadiusM": max_radius_dm / 10,
        "tiles": manifest_tiles,
    }
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "manifest.json").write_text(json.dumps(manifest, separators=(",", ":")) + "\n")

    return {
        "kept": len(radii),
        "tiles": len(manifest_tiles),
        "crown_radius_m_quantiles": quantiles(np.sort(np.array(radii)) / 10),
        "top_m_quantiles": quantiles(np.sort(np.array(tops)) / 10),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("raw_dir", type=Path, help="directory of `page-NNNN.csv` files")
    parser.add_argument("out_dir", type=Path, help="tile output directory (served)")
    parser.add_argument("debug_dir", type=Path, help="directory for `stats.json`")
    args = parser.parse_args()

    tiles: dict[tuple[int, int], list[KeyedTree]] = {}
    dropped: collections.Counter[str] = collections.Counter()
    equations: collections.Counter[str] = collections.Counter()
    rows = 0
    evergreen = 0
    started = time.monotonic()
    for page in sorted(args.raw_dir.glob("page-*.csv")):
        with page.open(newline="", encoding="utf-8") as f:
            for row in csv.DictReader(f):
                rows += 1
                try:
                    dbh = float(row["dbh"])
                except ValueError:
                    dropped["no_dbh"] += 1
                    continue
                if dbh <= 0:
                    dropped["zero_dbh"] += 1
                    continue
                if dbh > MAX_DBH_IN:
                    dropped["dbh_over_100_in"] += 1
                    continue
                geometry = row["geometry"].strip()
                if not geometry.startswith("POINT"):
                    dropped["no_point"] += 1
                    continue
                lon_text, lat_text = geometry[geometry.index("(") + 1 : geometry.index(")")].split()
                x, y = tf.lonlat_to_units(np.array([float(lon_text)]), np.array([float(lat_text)]))
                X = int(round(float(x[0])))
                Y = int(round(float(y[0])))
                c = crown(row["genusspecies"], dbh)
                species, _ = species_for(row["genusspecies"])
                equations[species.code] += 1
                evergreen += c.evergreen
                base_dm = round(c.base_m * 10)
                tree = trf.Tree(
                    X,
                    Y,
                    max(1, round(c.radius_m * 10)),
                    base_dm,
                    max(1, round(c.top_m * 10) - base_dm),
                    c.evergreen,
                )
                tx = X // tf.TILE_UNITS
                ty = Y // tf.TILE_UNITS
                key = morton(X - tx * tf.TILE_UNITS, Y - ty * tf.TILE_UNITS)
                tiles.setdefault((tx, ty), []).append((key, int(row["objectid"]), tree))
        kept = sum(len(v) for v in tiles.values())
        print(f"{page.name}: {kept} kept, {len(tiles)} tiles, {time.monotonic() - started:.0f} s", flush=True)

    sizes = write_tiles(args.out_dir, tiles, INVENTORY)
    stats = {
        "rows": rows,
        "evergreen": evergreen,
        "dropped": dict(dropped),
        "equations": dict(equations.most_common()),
        **sizes,
    }
    args.debug_dir.mkdir(parents=True, exist_ok=True)
    (args.debug_dir / "stats.json").write_text(json.dumps(stats, indent=2) + "\n")
    print(json.dumps(stats, indent=2))


if __name__ == "__main__":
    main()
