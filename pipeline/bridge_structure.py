"""What stands over the walkways of big bridges, and the walkways' own heights, from the LiDAR.

The city's survey has one height across a bridge's whole width, but a walkway can be meters above or below the road,
and be shaded by towers, trusses, and higher decks.
`deck_build.py` uses this for every bridge with enough of a mapped walkway on it, where the LiDAR's returns are saved:

- `Walkway`: the walkway's height along it, as the lowest full surface near it.
- `beams`: everything higher than a walker's head, as blocks of 2 m, in the air or not.
  Blocks of 1 m were three to eight times as many, and took the shade's average error, of 5% to 13% on most bridges, down by only 2 to 6 points.

It's in Python for `shapely` and `numpy`, like the rest of the deck pipeline, and takes seconds.
"""

import math
from collections import defaultdict
from collections.abc import Callable
from pathlib import Path

import numpy as np
import numpy.typing as npt
import shapely
from scipy.spatial import KDTree

import tileformat as tf
import walkformat as wf

FloatArray = npt.NDArray[np.float64]
# Coordinates in degrees to local meters, and points to a bridge's surveyed height there.
type ToMeters = Callable[[FloatArray], FloatArray]
type Heights = Callable[[FloatArray], FloatArray]

# The kinds of ways that are a walkway of their own, not a street's.
WALKWAYS = {wf.KINDS.index(kind) for kind in ("footway", "path", "pedestrian", "cycleway")}
# A bridge counts when it has this much of a walkway on it.
MIN_WALKWAY_M = 100.0
# The walkway's height is read this often along it, from the returns this near.
# Its outline is made of circles around those points, so any farther apart would leave it scalloped, which is slow to draw.
STEP_M = 1.0
NEAR_M = 1.2
MIN_RETURNS = 12
# It's this near the bridge's surveyed height, which is for the whole width.
MAX_OFF_M = 7.0
# A surface is a half meter with at least this share of the returns that the fullest one has.
FULL_SHARE = 0.3
SURFACE_M = 0.5
# Each height is the middle one of those this near.
SMOOTH_M = 12.0
HALF_WIDTH_M = 1.5
# A road's deck beside a walkway is at most as high as it: what the LiDAR has over it is beams.
BESIDE_M = 20.0
# What's lower over the walkway than this is its railings and the people on it.
HEAD_M = 2.2
# Structure farther than this from a walkway hardly shades it.
REACH_M = 60.0
# A block is full when enough of its parts have returns: two, so that a lone bird or haze doesn't count.
BLOCK_M = 2.0
PART_M = 0.5
PART_RETURNS = 2
# Of 0.05 to 0.3, this gave the shade nearest the returns' own on most of seven bridges: less is too solid for open trusses.
MIN_FILL = 0.15
# The app takes a beam to shade only what's under its bottom, and a walkway can climb past that of a tower it's coming to.
# So the lowest blocks of anything taller than this are a piece of their own, and the rest still shades the walkway there.
TALL_BLOCKS = 4
FOOT_BLOCKS = 2


def read_walkways(walk_tiles: Path, to_m: ToMeters) -> npt.NDArray[np.object_]:
    """The walkways on bridges, as lines in local meters, from the walking graph's tiles."""
    lines = []
    for path in sorted(walk_tiles.glob("*/*.bin")):
        tile = wf.decode_tile(path.read_bytes())
        # Its coordinates are from its own corner.
        corner = np.array([tile.x, tile.y]) * tf.TILE_UNITS
        for edge in tile.edges:
            if edge.kind_flags & wf.FLAG_BIT["bridge"] and edge.kind_flags & ((1 << wf.KIND_BITS) - 1) in WALKWAYS:
                units = np.vstack([tile.nodes[edge.a], edge.interior, tile.nodes[edge.b]]) + corner
                lines.append(shapely.LineString(to_m(np.column_stack(tf.units_to_lonlat(units[:, 0], units[:, 1])))))
    return np.array(lines, dtype=object)


class Walkway:
    """A bridge's walkways: points along them with the height at each, where the LiDAR saw them."""

    def __init__(self, points: FloatArray) -> None:
        self.points = points
        self.tree = KDTree(points[:, :2])

    def height_near(self, at: FloatArray, reach_m: float = math.inf) -> FloatArray:
        """The height of the nearest walkway to each point, `NaN` when it's farther than `reach_m`."""
        distance, index = self.tree.query(at[:, :2], distance_upper_bound=reach_m)
        return np.where(np.isfinite(distance), np.append(self.points[:, 2], np.nan)[index], np.nan)

    def strips(self, step_m: float) -> list[tuple[float, shapely.Geometry]]:
        """The walkways' outlines by height, to `step_m`, none over another."""
        rounded = np.round(self.points[:, 2] / step_m) * step_m
        squares = shapely.buffer(shapely.points(self.points[:, :2]), HALF_WIDTH_M, quad_segs=2)
        found: list[tuple[float, shapely.Geometry]] = []
        taken: shapely.Geometry = shapely.Polygon()
        for height in np.unique(rounded):
            shape = shapely.difference(shapely.union_all(squares[rounded == height]), taken)
            taken = shapely.union(taken, shape)
            found.append((float(height), shape))
        return found


def find_walkway(lines: npt.NDArray[np.object_], returns: FloatArray, surveyed: Heights) -> Walkway | None:
    """The heights along the walkways on a bridge, given its returns and what was surveyed, or `None` if the LiDAR has none of them."""
    parts = [
        shapely.get_coordinates(shapely.line_interpolate_point(line, np.arange(0, line.length, STEP_M)))
        for line in shapely.get_parts(lines)
        if line.length > 0
    ]
    if not parts or len(returns) == 0:
        return None
    at = np.concatenate(parts)
    expected = surveyed(at)
    height = np.full(len(at), np.nan)
    for i, near in enumerate(KDTree(returns[:, :2]).query_ball_point(at, NEAR_M)):
        z = returns[near, 2]
        z = z[np.abs(z - expected[i]) < MAX_OFF_M]
        if len(z) >= MIN_RETURNS:
            height[i] = lowest_surface(z)
    seen = np.isfinite(height)
    if not seen.any():
        return None
    at, height = at[seen], height[seen]
    smooth = [float(np.median(height[near])) for near in KDTree(at).query_ball_point(at, SMOOTH_M)]
    return Walkway(np.column_stack([at, smooth]))


def lowest_surface(z: FloatArray) -> float:
    """The lowest height where the returns are nearly as many as anywhere, so not a deck's over it."""
    bins = np.floor(z / SURFACE_M).astype(np.int64)
    bins -= bins.min()
    counts = np.bincount(bins)
    first = int(np.flatnonzero(counts >= FULL_SHARE * counts.max())[0])
    return float(np.median(z[(bins == first) | (bins == first + 1)]))


def beams(returns: FloatArray, walkway: Walkway, along: FloatArray) -> list[tuple[float, float, shapely.Polygon]]:
    """What's over the walkers' heads: the bottom, top, and outline of each group of blocks, on a grid turned to run `along` the bridge."""
    floor = walkway.height_near(returns, REACH_M)
    points = returns[returns[:, 2] > floor + HEAD_M, :3]
    if len(points) == 0:
        return []
    turn = np.array([[along[0], -along[1]], [along[1], along[0]]])
    points = np.column_stack([points[:, :2] @ turn, points[:, 2]])
    parts, count = np.unique(np.floor(points / PART_M).astype(np.int64), axis=0, return_counts=True)
    size = round(BLOCK_M / PART_M)
    blocks, full = np.unique(parts[count >= PART_RETURNS] // size, axis=0, return_counts=True)
    blocks = blocks[full >= MIN_FILL * size**3]
    # Blocks on top of each other are one, and so then are those beside it of the same bottom and top.
    runs: defaultdict[tuple[int, int], list[tuple[int, int]]] = defaultdict(list)
    starts = np.flatnonzero(np.any(np.diff(blocks, axis=0, prepend=blocks[:1] - 2) != [0, 0, 1], axis=1))
    for run in np.split(blocks, starts[1:]):
        if len(run) > 0:
            x, y, bottom = run[0].tolist()
            top = bottom + len(run)
            if len(run) > TALL_BLOCKS:
                runs[bottom, bottom + FOOT_BLOCKS].append((x, y))
                bottom += FOOT_BLOCKS
            runs[bottom, top].append((x, y))
    found = []
    for (bottom, top), cells in sorted(runs.items()):
        corners = np.array(cells, dtype=np.float64) * BLOCK_M
        joined = shapely.union_all(shapely.box(corners[:, 0], corners[:, 1], corners[:, 0] + BLOCK_M, corners[:, 1] + BLOCK_M))
        for part in shapely.get_parts(joined):
            found.append((bottom * BLOCK_M, top * BLOCK_M, shapely.transform(shapely.simplify(part, 0), lambda c: c @ turn.T)))
    return found


def direction(shape: shapely.Geometry) -> FloatArray:
    """The unit direction a bridge runs, from the longer side of the box around it."""
    corners = shapely.get_coordinates(shapely.minimum_rotated_rectangle(shape))
    sides = np.diff(corners[:3], axis=0)
    longest: FloatArray = sides[int(np.argmax(np.hypot(sides[:, 0], sides[:, 1])))]
    return longest / np.hypot(*longest)
