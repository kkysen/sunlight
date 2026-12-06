"""Find the ground floor: the terrain below which no walking node stands on the ground.

The terrain tiles are topobathymetric, so a river's surface or bottom reads below any ground (to -15 m).
The app clamps ground at `GROUND_FLOOR_M` (`src/terrainTiles.ts`), which this measures:
bilinear terrain at every node of an edge that is not `bridge`, `tunnel`, `indoor`, `covered`, or an `elevator`
(a node shared with such an edge counts, since the walk meets the ground there).
The floor is the 0.01th percentile of those nodes' terrain, rounded down to a meter,
not the minimum: the lowest nodes are construction pits that the 2017 survey caught, not today's ground.
"""

import argparse
import json
import math
from pathlib import Path

import numpy as np

import terrainformat as tef
import tileformat as tf
import walkformat as wf

SKIP_FLAGS = (
    wf.FLAG_BIT["bridge"] | wf.FLAG_BIT["tunnel"] | wf.FLAG_BIT["indoor"] | wf.FLAG_BIT["covered"]
)
ELEVATOR = wf.KINDS.index("elevator")
KIND_MASK = (1 << wf.KIND_BITS) - 1
FLOOR_QUANTILE = 0.0001


def ground_nodes(tile: wf.WalkTile) -> tf.IntArray:
    """World-unit positions of the tile's nodes on at least one edge that is on the ground."""
    used = np.zeros(len(tile.nodes), dtype=bool)
    for edge in tile.edges:
        if not edge.kind_flags & SKIP_FLAGS and edge.kind_flags & KIND_MASK != ELEVATOR:
            used[edge.a] = True
            used[edge.b] = True
    origin = np.array([tile.x * tf.TILE_UNITS, tile.y * tf.TILE_UNITS], dtype=np.int64)
    return tile.nodes[used] + origin


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("walk_tiles", type=Path)
    parser.add_argument("terrain_tiles", type=Path)
    args = parser.parse_args()
    manifest = json.loads((args.walk_tiles / "manifest.json").read_text())
    cache: dict[tuple[int, int], tef.DecodedTile | None] = {}

    def terrain(tx: int, ty: int) -> tef.DecodedTile | None:
        if (tx, ty) not in cache:
            path = args.terrain_tiles / str(tf.TILE_ZOOM) / str(tx) / f"{ty}.bin"
            cache[tx, ty] = tef.decode_tile(path.read_bytes()) if path.exists() else None
        return cache[tx, ty]

    heights: list[float] = []
    positions: list[tuple[int, int]] = []
    unknown = 0
    for entry in manifest["tiles"]:
        path = args.walk_tiles / str(tf.TILE_ZOOM) / str(entry["x"]) / f"{entry['y']}.bin"
        nodes = ground_nodes(wf.decode_tile(path.read_bytes()))
        for x, y in nodes.tolist():
            tile = terrain(x // tf.TILE_UNITS, y // tf.TILE_UNITS)
            got = None if tile is None else tef.elevation_at(tile, x, y)
            if got is None:
                unknown += 1
            else:
                heights.append(got)
                positions.append((x, y))
    h = np.array(heights)
    lowest = int(h.argmin())
    print(f"ground nodes with terrain: {len(h)}, without (NODATA or no tile): {unknown}")
    print(f"lowest: {h[lowest]:.2f} m at world units {positions[lowest]}")
    for q in (0.0001, 0.001, 0.01):
        print(f"{q * 100:g}th percentile: {np.quantile(h, q):.2f} m")
    print(f"nodes below -0.5 m: {int((h < -0.5).sum())}, below 0 m: {int((h < 0).sum())}")
    floor = math.floor(np.quantile(h, FLOOR_QUANTILE))
    print(f"GROUND_FLOOR_M (0.01th percentile, rounded down to a meter): {floor}")
    print(f"nodes below it: {int((h < floor).sum())}")


if __name__ == "__main__":
    main()
