"""The tile layers' `manifest.json` as it's served: a column of numbers per field, in place of an object per tile.

The app reads it with `manifestTiles` in `src/tileSource.ts`. `README.md`, "Served manifest", describes it.
A city's own build keeps an object per tile, which its checks read.
"""

from typing import cast

type Manifest = dict[str, object]

# Tile-local units per step of the content bounds, about 3.6 m.
BOUNDS_UNITS = 256
LOWER = {"minX", "minY"}
UPPER = {"maxX", "maxY"}
# Per layer, the fields the app reads. The walking tiles' bounds aren't: it takes the tiles around a walk by address.
COLUMNS = {
    "buildings": ["x", "y", "buildings", "minX", "minY", "maxX", "maxY"],
    "trees": ["x", "y", "trees", "minX", "minY", "maxX", "maxY"],
    "walk": ["x", "y", "nodes", "edges"],
    "terrain": ["x", "y", "minDm", "maxDm", "noData"],
}


def stored(field: str, value: int) -> int:
    """A field's value as served: bounds in steps of `BOUNDS_UNITS`, never inside the exact ones.

    An upper bound is stored as the step just past it, so it's read as `step * BOUNDS_UNITS - 1`:
    content that ends on a tile's last unit then still ends in that tile.
    """
    if field in LOWER:
        return value // BOUNDS_UNITS
    if field in UPPER:
        return value // BOUNDS_UNITS + 1
    return value


def served_manifest(layer: str, manifest: Manifest) -> Manifest:
    """A layer's manifest with its list of tiles as columns."""
    tiles = cast(list[dict[str, int]], manifest["tiles"])
    columns = {field: [stored(field, tile[field]) for tile in tiles] for field in COLUMNS[layer]}
    bounds = {"boundsUnits": BOUNDS_UNITS} if LOWER & columns.keys() else {}
    return {**manifest, **bounds, "tiles": columns}
