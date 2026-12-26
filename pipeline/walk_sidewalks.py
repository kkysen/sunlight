"""Sidewalks from the cities' curb lines, for the streets whose sidewalks OpenStreetMap doesn't have.

Without them a street is walked along its centerline, with the shade of the middle of the road on both sides.
Each polygon is the land inside a block's curbs, so a line just inside its edge runs along the sidewalks around it.
`sidewalk_lines` keeps the parts of that line beside a street, where no walk is mapped already.
`walk_build.py` then drops the streets that have a sidewalk on both sides, joins these to what crosses them, and links the corners. See `WALK.md`.
"""

import csv
from pathlib import Path

import numpy as np
import shapely
import shapely.ops

import tileformat as tf
import walkformat as wf

# How far inside the curb people walk: the app looks 0.8 m to each side of it (`SIDEWALK_SIDE_M`),
# which stays on an 8 ft sidewalk, the narrowest usual one.
INSET_M = 1.6
# Land with no room for a circle this wide is a median or a traffic island.
MIN_ACROSS_M = 10.0
# Alleys and driveways (`service`) have no sidewalks.
STREET_KINDS = ("residential", "living_street", "unclassified", "road", "tertiary", "secondary", "primary", "trunk")
# How far the line may be from the centerline, as for `walk_build.py`'s doubled streets.
REACH_M = {"residential": 15.0, "living_street": 15.0, "unclassified": 15.0, "road": 15.0}
REACH_BUSY_M = 25.0
# A mapped walk this close to the line and along it is the same sidewalk.
MAPPED_M = 5.0
# The line is on a sidewalk of the city's survey if it's within this of one.
PAVED_M = 1.0
# Directions agree to within about 30 degrees.
PARALLEL_COS = 0.85
STEP_M = 4.0
# Corners, where the line is beside neither street, are kept up to this length.
MAX_CORNER_M = 24.0
MIN_RUN_M = 16.0
SIMPLIFY_M = 0.25
# A crossing point this close to an edge's end uses its node.
SNAP_M = 0.5
# The `way_ids` entry of these sidewalks, which aren't OSM ways.
SIDEWALK_WAY = -1
SIDEWALK_FLAGS = wf.KINDS.index("footway") | wf.FLAG_BIT["sidewalk"]
KIND_MASK = (1 << wf.KIND_BITS) - 1


def read_curbs(folder: Path) -> list[shapely.Polygon]:
    """The land inside the curbs, or the surveyed sidewalks, in world units, from CSV pages with `the_geom` as WKT in degrees."""
    csv.field_size_limit(1 << 30)
    found: list[shapely.Polygon] = []
    for page in sorted(folder.glob("page-*.csv")):
        with page.open(newline="", encoding="utf-8") as f:
            texts = [row["the_geom"] for row in csv.DictReader(f) if row["the_geom"]]
        # As objects, since an array of text gives each the room of the longest.
        shapes = shapely.force_2d(shapely.from_wkt(np.array(texts, dtype=object)))
        units = shapely.transform(shapes, lambda c: np.column_stack(tf.lonlat_to_units(c[:, 0], c[:, 1])))
        found.extend(p for p in shapely.get_parts(shapely.make_valid(units)) if p.geom_type == "Polygon")
    return found


def edge_lines(nodes: np.ndarray, a: list[int], b: list[int], interior: list[np.ndarray], edges: np.ndarray) -> np.ndarray:
    """The geometry of some edges, in world units."""
    lines = [np.vstack([nodes[a[i]], interior[i], nodes[b[i]]]) for i in edges.tolist()]
    counts = [len(line) for line in lines]
    if not lines:
        return np.array([], dtype=object)
    return np.asarray(shapely.linestrings(np.concatenate(lines).astype(np.float64), indices=np.repeat(np.arange(len(lines)), counts)))


def directions(lines: np.ndarray, at: np.ndarray, reach: float) -> np.ndarray:
    """The unit direction of each line at a distance along it, over `reach` to each side."""
    length = shapely.length(lines)
    back = shapely.get_coordinates(shapely.line_interpolate_point(lines, np.maximum(0.0, at - reach)))
    on = shapely.get_coordinates(shapely.line_interpolate_point(lines, np.minimum(length, at + reach)))
    along = on - back
    return along / np.maximum(np.hypot(along[:, 0], along[:, 1]), 1e-9)[:, None]


def beside(points: np.ndarray, heading: np.ndarray, lines: np.ndarray, tree: shapely.STRtree, reach: np.ndarray, unit_m: float) -> np.ndarray:
    """Which points have one of `lines` within its `reach`, in meters, running the same way."""
    result = np.zeros(len(points), bool)
    if len(lines) == 0:
        return result
    shapes = shapely.points(points)
    i, j = tree.query(shapes, predicate="dwithin", distance=reach.max() / unit_m)
    along = shapely.line_locate_point(lines[j], shapes[i])
    near = shapely.distance(shapes[i], lines[j]) * unit_m <= reach[j]
    i, j, along = i[near], j[near], along[near]
    same = np.abs((heading[i] * directions(lines[j], along, 1.0 / unit_m)).sum(axis=1)) >= PARALLEL_COS
    result[i[same]] = True
    return result


def runs(wanted: np.ndarray, blocked: np.ndarray, step_m: float) -> list[tuple[int, int]]:
    """Stretches of a closed ring of points to keep, as first and one past the last, which can go past the ring's end."""
    n = len(wanted)
    if wanted.all():
        return [(0, n)]
    if not wanted.any():
        return []
    # From just past a point that isn't wanted, so no stretch goes over the start.
    start = int(np.flatnonzero(~wanted)[0])
    ring = np.roll(wanted, -start)
    walls = np.roll(blocked, -start)
    edges = np.flatnonzero(np.diff(np.concatenate([[False], ring, [False]]).astype(np.int8)))
    found = [(int(p), int(q)) for p, q in edges.reshape(-1, 2)]
    joined = [found[0]]
    for p, q in found[1:]:
        last = joined[-1]
        if (p - last[1]) * step_m <= MAX_CORNER_M and not walls[last[1] : p].any():
            joined[-1] = (last[0], q)
        else:
            joined.append((p, q))
    # The corner at the ring's start.
    first, last = joined[0], joined[-1]
    gap = np.arange(last[1], first[0] + n) % n
    if len(gap) * step_m <= MAX_CORNER_M and not walls[gap].any():
        if len(joined) == 1:
            return [(0, n)]
        joined = [*joined[1:-1], (last[0], first[1] + n)]
    kept = [(p + start, q + start) for p, q in joined if (q - p) * step_m >= MIN_RUN_M]
    return [(p - n, q - n) if p >= n else (p, q) for p, q in kept]


def sidewalk_lines(
    curbs: list[shapely.Polygon],
    streets: np.ndarray,
    reach: np.ndarray,
    mapped: np.ndarray,
    unit_m: float,
    paved: list[shapely.Polygon] | None = None,
) -> list[np.ndarray]:
    """Where the missing sidewalks run, given the streets that need them and the walks mapped already.

    With the sidewalks the city has surveyed, `paved`, only where one is.
    """
    paved_tree = None if paved is None else shapely.STRtree(paved)
    street_tree = shapely.STRtree(streets)
    mapped_tree = shapely.STRtree(mapped)
    shapes = np.array(curbs, dtype=object)
    wide = ~shapely.is_empty(shapely.buffer(shapes, -MIN_ACROSS_M / 2 / unit_m))
    near = np.unique(street_tree.query(shapes, predicate="dwithin", distance=REACH_BUSY_M / unit_m)[0])
    lines: list[np.ndarray] = []
    for i in near[wide[near]].tolist():
        for part in shapely.get_parts(shapely.buffer(shapes[i], -INSET_M / unit_m)):
            # A block's holes are courts inside it, unless a street is in one.
            for ring in [part.exterior, *part.interiors]:
                count = int(ring.length * unit_m / STEP_M)
                if count < 8:
                    continue
                at = np.arange(count) * ring.length / count
                rings = np.full(count, ring, dtype=object)
                points = shapely.get_coordinates(shapely.line_interpolate_point(rings, at))
                heading = directions(rings, at, 1.0 / unit_m)
                blocked = beside(points, heading, mapped, mapped_tree, np.full(len(mapped), MAPPED_M), unit_m)
                wanted = beside(points, heading, streets, street_tree, reach, unit_m) & ~blocked
                if paved_tree is not None:
                    on = np.zeros(count, bool)
                    on[paved_tree.query(shapely.points(points), predicate="dwithin", distance=PAVED_M / unit_m)[0]] = True
                    wanted &= on
                twice = shapely.LineString(np.vstack([shapely.get_coordinates(ring), shapely.get_coordinates(ring)[1:]]))
                for first, end in runs(wanted, blocked, ring.length * unit_m / count):
                    # A whole ring closes; any other run ends at its last point.
                    last = first + count if end - first >= count else end - 1
                    piece = shapely.ops.substring(twice, first * ring.length / count, last * ring.length / count)
                    lines.append(shapely.get_coordinates(piece.simplify(SIMPLIFY_M / unit_m)))
    return lines
