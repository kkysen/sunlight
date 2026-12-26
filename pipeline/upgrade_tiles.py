"""Re-encode a city's `SLB1` and `SLT1` tiles, from builds before `SLB2` and `SLT2`, for `merge_cities.py`.

So a change of format doesn't need every city built again.
"""

from collections.abc import Callable
from pathlib import Path
from typing import cast

import numpy as np

import tileformat as tf
import treeformat as trf
from build_tiles import oriented
from served_manifest import Manifest
from tree_build import content_bounds

type Entry = dict[str, int]
# A tile's manifest entry and its bytes.
type Upgraded = tuple[Entry, bytes]


def upgrade_buildings(data: bytes) -> Upgraded | None:
    """The tile with its vertices rounded to the coarser grid, or None if no building is left."""
    tile = tf.decode_tile(data)
    origin = np.array([tile.x * tf.TILE_UNITS, tile.y * tf.TILE_UNITS], dtype=np.int64)
    buildings: list[tf.Building] = []
    for building in tile.buildings:
        polygons: list[tf.Polygon] = []
        for exterior, *holes in building.polygons:
            outer = tf.quantize_ring(exterior)
            if outer is None:
                continue
            inner = [hole for hole in map(tf.quantize_ring, holes) if hole is not None]
            polygons.append([oriented(outer, True) + origin, *(oriented(hole, False) + origin for hole in inner)])
        if polygons:
            buildings.append(tf.Building(building.height_dm, polygons))
    if not buildings:
        return None
    encoded = tf.encode_tile(tile.x, tile.y, buildings)
    points = np.vstack([ring for b in buildings for polygon in b.polygons for ring in polygon]) - origin
    (min_x, min_y), (max_x, max_y) = points.min(axis=0).tolist(), points.max(axis=0).tolist()
    entry = {"x": tile.x, "y": tile.y, "buildings": len(buildings), "bytes": len(encoded)}
    return {**entry, "minX": min_x, "minY": min_y, "maxX": max_x, "maxY": max_y}, encoded


def upgrade_trees(data: bytes) -> Upgraded | None:
    """The tile with its trunks moved to the middles of the coarser grid's cells."""
    tile = trf.decode_tile(data)
    trees = tile.trees
    for tree in trees:
        tree.x += tile.x * tf.TILE_UNITS
        tree.y += tile.y * tf.TILE_UNITS
    trees = [trf.quantize(tree) for tree in trees]
    encoded = trf.encode_tile(tile.x, tile.y, trees)
    entry = {"x": tile.x, "y": tile.y, "trees": len(trees), "bytes": len(encoded)}
    return {**entry, **content_bounds(tile.x, tile.y, trees)}, encoded


# For each old format, the new one, the layer's total, and how to re-encode a tile.
UPGRADES: dict[str, tuple[str, str, Callable[[bytes], Upgraded | None]]] = {
    "SLB1": ("SLB2", "buildings", upgrade_buildings),
    "SLT1": ("SLT2", "trees", upgrade_trees),
}


def upgrade_layer(manifest: Manifest, layer_dir: Path) -> tuple[Manifest, dict[str, bytes]]:
    """A layer's manifest and the bytes of its re-encoded tiles by path; both unchanged and empty if its format is current."""
    upgrade = UPGRADES.get(cast(str, manifest["format"]))
    if upgrade is None:
        return manifest, {}
    new_format, total, upgrade_tile = upgrade
    entries: list[Entry] = []
    tiles: dict[str, bytes] = {}
    for old in cast(list[Entry], manifest["tiles"]):
        name = f"15/{old['x']}/{old['y']}.bin"
        upgraded = upgrade_tile((layer_dir / name).read_bytes())
        if upgraded is not None:
            entry, tiles[name] = upgraded
            entries.append(entry)
    return {**manifest, "format": new_format, total: sum(e[total] for e in entries), "tiles": entries}, tiles
