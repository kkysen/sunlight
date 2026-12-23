"""Add the LiDAR's crowns (`canopy_crowns.py`) to the street-tree tiles (`tree_build.py`).

A crown is left out when the inventory already has it: when an inventoried trunk is under it,
or it's well inside an inventoried tree's crown. It's also left out when its middle is in a building's footprint
(a building newer than the 2017 flight, or a tree over a roof, whose shade the building's own mostly covers).
Writes tiles and a manifest as `tree_build.py` does, and `<debug_dir>/canopy_stats.json`. See `TREES.md`.
"""

import argparse
import json
import time
from pathlib import Path

import numpy as np
import numpy.typing as npt
import shapely
from scipy.spatial import cKDTree

import tileformat as tf
import treeformat as trf
from build_tiles import morton, tile_center_lat
from tree_build import INVENTORY, KeyedTree, write_tiles

SOURCE = {
    "dataset": f"{INVENTORY['dataset']}; NYC 2017 Topobathymetric LiDAR (7sc8-jtbz) and Land Cover (he6d-2qns)",
    "url": INVENTORY["url"],
}

# The city's tallest known tree, the Queens Giant, is about 41 m; what's taller is by a tower or on a roof.
MAX_TOP_M = 41.0

Floats = npt.NDArray[np.float64]
Bools = npt.NDArray[np.bool_]
Tile = tuple[int, int]


def in_inventory(crowns: Floats, trees: Floats) -> Bools:
    """Which crowns the inventory has; each row of both is x, y, and radius, in the same units.

    A trunk is under the crown, or the crown is inside a tree's, all but at most a quarter of its width.
    """
    known = np.zeros(len(crowns), bool)
    if len(crowns) == 0 or len(trees) == 0:
        return known
    # Every pair closer than the larger of the two radii.
    pairs = cKDTree(crowns[:, :2]).sparse_distance_matrix(
        cKDTree(trees[:, :2]), max(crowns[:, 2].max(), trees[:, 2].max()), output_type="coo_matrix"
    )
    radius = crowns[pairs.row, 2]
    near = (pairs.data <= radius) | (pairs.data + radius / 2 <= trees[pairs.col, 2])
    known[pairs.row[near]] = True
    return known


def around(tile: Tile) -> list[Tile]:
    return [(tile[0] + dx, tile[1] + dy) for dx in (-1, 0, 1) for dy in (-1, 0, 1)]


def footprints(buildings_dir: Path, tile: Tile) -> list[shapely.Polygon]:
    """The footprints in one building tile, in world units."""
    path = buildings_dir / str(tf.TILE_ZOOM) / str(tile[0]) / f"{tile[1]}.bin"
    if not path.exists():
        return []
    origin = np.array(tile) * tf.TILE_UNITS
    return [
        shapely.Polygon(rings[0] + origin, [ring + origin for ring in rings[1:]])
        for building in tf.decode_tile(path.read_bytes()).buildings
        for rings in building.polygons
    ]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("trees_dir", type=Path, help="street-tree tiles from `tree_build.py`")
    parser.add_argument("crowns_dir", type=Path)
    parser.add_argument("buildings_dir", type=Path, help="building tiles from `build_tiles.py`")
    parser.add_argument("out_dir", type=Path, help="tile output directory (served)")
    parser.add_argument("debug_dir", type=Path)
    args = parser.parse_args()
    if args.out_dir.resolve() == args.trees_dir.resolve():
        parser.error("the output would replace the street-tree tiles it's made from")
    started = time.monotonic()

    inventory: dict[Tile, list[trf.Tree]] = {}
    for path in sorted(args.trees_dir.glob(f"{tf.TILE_ZOOM}/*/*.bin")):
        decoded = trf.decode_tile(path.read_bytes())
        ox, oy = decoded.x * tf.TILE_UNITS, decoded.y * tf.TILE_UNITS
        for t in decoded.trees:
            t.x += ox
            t.y += oy
        inventory[(decoded.x, decoded.y)] = decoded.trees
    print(f"{sum(map(len, inventory.values()))} inventoried trees, {time.monotonic() - started:.0f} s", flush=True)

    found = np.concatenate([np.load(path) for path in sorted(args.crowns_dir.glob("*.npy"))])
    crowns = len(found)
    found = found[found[:, 4] <= MAX_TOP_M]
    x, y = tf.lonlat_to_units(found[:, 0], found[:, 1])
    X, Y = np.rint(x).astype(np.int64), np.rint(y).astype(np.int64)
    tile_of = np.column_stack([X, Y]) // tf.TILE_UNITS
    order = np.lexsort((tile_of[:, 1], tile_of[:, 0]))
    starts = np.nonzero(np.any(np.diff(tile_of[order], axis=0, prepend=-1) != 0, axis=1))[0]
    by_tile: dict[Tile, npt.NDArray[np.int64]] = {
        (int(tile_of[rows[0], 0]), int(tile_of[rows[0], 1])): rows for rows in np.split(order, starts[1:])
    }

    tiles: dict[Tile, list[KeyedTree]] = {}
    known_count = built_count = added = 0
    for tile in sorted(inventory.keys() | by_tile.keys()):
        ox, oy = tile[0] * tf.TILE_UNITS, tile[1] * tf.TILE_UNITS
        keyed: list[KeyedTree] = [(morton(t.x - ox, t.y - oy), i, t) for i, t in enumerate(inventory.get(tile, []))]
        rows = by_tile.get(tile)
        if rows is not None:
            per_m = 1 / tf.meters_per_unit(tile_center_lat(*tile))
            near = [t for other in around(tile) for t in inventory.get(other, [])]
            trees = np.array([(t.x, t.y, t.radius_dm / 10 * per_m) for t in near], np.float64).reshape(-1, 3)
            known = in_inventory(np.column_stack([X[rows], Y[rows], found[rows, 2] * per_m]), trees)
            roofs = shapely.STRtree([p for other in around(tile) for p in footprints(args.buildings_dir, other)])
            built = np.zeros(len(rows), bool)
            built[roofs.query(shapely.points(X[rows], Y[rows]), predicate="intersects")[0]] = True
            known_count += int(known.sum())
            built_count += int((built & ~known).sum())
            for row in rows[~known & ~built]:
                radius, base, top = found[row, 2:]
                base_dm = round(base * 10)
                tree = trf.Tree(
                    int(X[row]),
                    int(Y[row]),
                    max(1, round(radius * 10)),
                    base_dm,
                    max(1, round(top * 10) - base_dm),
                    False,
                )
                # After the inventory's trees at the same point.
                keyed.append((morton(tree.x - ox, tree.y - oy), len(near) + int(row), tree))
                added += 1
        if keyed:
            tiles[tile] = keyed
    sizes = write_tiles(args.out_dir, tiles, SOURCE)
    stats = {
        "crowns": crowns,
        "too_tall": crowns - len(found),
        "in_inventory": known_count,
        "in_buildings": built_count,
        "added": added,
        **sizes,
    }
    args.debug_dir.mkdir(parents=True, exist_ok=True)
    (args.debug_dir / "canopy_stats.json").write_text(json.dumps(stats, indent=2) + "\n")
    print(json.dumps(stats, indent=2), f"{time.monotonic() - started:.0f} s")


if __name__ == "__main__":
    main()
