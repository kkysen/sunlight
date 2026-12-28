"""Walks over open lawns, which have no paths of their own: a grid over each, joined to the paths around it.

Only the lawns in `LAWNS` get one. OpenStreetMap maps the White House's lawns just as it does the National Mall's, as grass in a park,
so nothing in it says which can be walked on. Whether one is closed for a while, such as for reseeding, isn't known either. See `WALK.md`.
"""

from collections.abc import Iterator
from pathlib import Path

import numpy as np
import numpy.typing as npt
import osmium
import shapely
from osmium.geom import WKBFactory

# Where the grass that OpenStreetMap maps is a lawn that's open to walk on, by city: west, south, east, and north, all checked by hand.
LAWNS: dict[str, dict[str, tuple[float, float, float, float]]] = {
    "dc": {
        "National Mall, from 3rd St to 14th St": (-77.0322, 38.8887, -77.0154, 38.8906),
        "Washington Monument grounds": (-77.0395, 38.8877, -77.0320, 38.8920),
    },
}
# Between the grid's lines, and how far a lawn's edge can be from the middle of the path beside it.
GRID_M = 15.0
TO_PATH_M = 12.0
# Kept from what can't be walked through.
CLEAR_M = 1.0
# To the 16 nearest directions, so that a walk over the grid is at most 3% longer than a straight line. The other 8 are these backward.
STEPS = ((1, 0), (0, 1), (1, 1), (1, -1), (2, 1), (2, -1), (1, 2), (1, -2))
BARRIERS = {"fence", "wall", "hedge", "retaining_wall", "city_wall", "guard_rail", "jersey_barrier"}
# The `way_ids` entry of these walks, which aren't OSM ways.
LAWN_WAY = -2

type Point = tuple[float, float]


def is_blocked(tags: osmium.osm.TagList) -> bool:
    """Whether an area can't be walked through."""
    return (
        tags.get("building", "no") != "no"
        or tags.get("natural") in ("water", "scrub")
        or tags.get("landuse") in ("construction", "flowerbed")
        or tags.get("leisure") in ("garden", "ice_rink", "swimming_pool")
        or tags.get("access") in ("no", "private", "permit")
        or tags.get("barrier") in BARRIERS
    )


def read_lawns(pbf: Path, city: str) -> tuple[list[shapely.Geometry], list[shapely.Geometry]]:
    """A city's open lawns and what stands in the way near them, in degrees."""
    boxes = [shapely.box(*box) for box in LAWNS.get(city, {}).values()]
    if not boxes:
        return [], []
    near = shapely.union_all(boxes)
    shapely.prepare(near)
    shapes = WKBFactory()
    lawns: list[shapely.Geometry] = []
    blocks: list[shapely.Geometry] = []
    for item in osmium.FileProcessor(str(pbf)).with_areas(osmium.filter.EmptyTagFilter()):
        if item.is_area():
            grass = item.tags.get("landuse") == "grass" and item.tags.get("access") not in ("no", "private")
            if not grass and not is_blocked(item.tags):
                continue
            shape = shapely.from_wkb(shapes.create_multipolygon(item))
            if grass and near.contains(shape.centroid):
                lawns.append(shape)
            elif not grass and near.intersects(shape):
                blocks.append(shape)
        elif item.is_way() and item.tags.get("barrier") in BARRIERS and len(item.nodes) > 1:
            line = shapely.LineString([(node.lon, node.lat) for node in item.nodes])
            if near.intersects(line):
                blocks.append(line)
    return lawns, blocks


def grid(lawn: shapely.Polygon, spacing: float) -> tuple[list[Point], list[tuple[int, int]]]:
    """Points `spacing` apart over a lawn, in rows along its longer side, and the pairs of them with a straight walk between."""
    frame = shapely.get_coordinates(shapely.oriented_envelope(lawn))
    sides = frame[1:3] - frame[:2]
    along = sides[np.argmax(np.hypot(*sides.T))]
    along = along / np.hypot(*along)
    across = np.array([-along[1], along[0]])
    corners = np.column_stack([frame @ along, frame @ across])
    low, size = corners.min(axis=0), np.ptp(corners, axis=0)
    # Evenly from side to side, half a step from each.
    count = np.maximum(1, np.rint(size / spacing)).astype(int)
    shapely.prepare(lawn)
    index: dict[tuple[int, int], int] = {}
    points: list[Point] = []
    for i, j in np.ndindex(*count):
        u, v = low + (np.array([i, j]) + 0.5) * size / count
        x, y = u * along + v * across
        if shapely.contains_xy(lawn, x, y):
            index[(i, j)] = len(points)
            points.append((float(x), float(y)))
    pairs = [(a, index[(i + di, j + dj)]) for (i, j), a in index.items() for di, dj in STEPS if (i + di, j + dj) in index]
    lines = shapely.linestrings([[points[a], points[b]] for a, b in pairs]) if pairs else np.zeros(0, object)
    inside: npt.NDArray[np.bool_] = shapely.contains(lawn, lines)
    return points, [pair for pair, keep in zip(pairs, inside, strict=True) if keep]


def walkable(lawns: list[shapely.Geometry], blocks: list[shapely.Geometry], clear: float) -> Iterator[shapely.Polygon]:
    """The lawns' parts that are clear of what stands in the way."""
    blocked = shapely.union_all([block.buffer(clear) for block in blocks])
    for part in shapely.get_parts(shapely.difference(shapely.union_all(lawns), blocked)):
        if isinstance(part, shapely.Polygon):
            yield part
