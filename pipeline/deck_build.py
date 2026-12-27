"""Build the decks of viaducts and bridges, which cast shade on what's under and beside them.

Fetches the city's planimetric outlines of bridges (`r9cu-9r7b`) and elevated stations (`dwer-xbgx`),
and the heights it surveyed along decks (`9uxf-ng6q`), into `<raw_dir>`, unless they're there already.
Most footbridges have no surveyed heights, so theirs come from the LiDAR's returns (`nyc_deck_lidar.py`).
So do the heights of big bridges' walkways, and what stands over them (`bridge_structure.py`).
Cuts each outline into pieces of one height each, leaving out what is on the ground,
and writes them to `<out_dir>/decks.json`. See `DECKS.md`.
"""

import argparse
import json
import math
import urllib.parse
import urllib.request
from collections import Counter
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from pathlib import Path

import numpy as np
import numpy.typing as npt
import shapely
from pyproj import Transformer
from scipy.sparse import coo_array
from scipy.sparse.csgraph import connected_components
from scipy.spatial import KDTree

from build_record import build_record
import terrainformat as tef
import tileformat as tf
from bridge_structure import BESIDE_M, MIN_WALKWAY_M, REACH_M, Walkway, beams, direction, find_walkway, read_walkways
from deckformat import KINDS

FloatArray = npt.NDArray[np.float64]

BASE_URL = "https://data.cityofnewyork.us/resource"
# Each file's dataset and the rows wanted of it.
SOURCES = {
    # All but tunnels (2310).
    "bridges.geojson": ("r9cu-9r7b", "feat_code in('2300','2320','2330','2340','2350')"),
    "stations.geojson": ("dwer-xbgx", "feat_code='2140'"),
    # Heights at the start, middle, and end of each bridge, and every 200 feet between.
    "heights.geojson": ("9uxf-ng6q", "sub_code='300020'"),
}
ROW_LIMIT = 100_000
KIND_OF = {"2300": "road", "2350": "road", "2320": "rail", "2340": "rail", "2140": "rail", "2330": "foot"}
FEET = 0.3048

# Local meters around the middle of the city: an equirectangular projection, as the app's.
REF_LON, REF_LAT = -73.97, 40.71
M_PER_DEG = 6_371_008.8 * math.pi / 180
M_PER_DEG_LON = M_PER_DEG * math.cos(math.radians(REF_LAT))

# Outlines are cut into squares this wide, each of one height, then joined again where the height is the same.
CELL_M = 8.0
HEIGHT_STEP_M = 0.5
# A deck lower than this over the ground is taken to be on it: nobody walks under it, and it shades next to nothing.
MIN_CLEARANCE_M = 3.0
# A road this near a walkway's height is beside it, so the walkway is cut out of it. Any other passes over or under.
SAME_LEVEL_M = 2.0
# A height this far outside an outline still counts as on it.
POINT_SLACK_M = 2.0
# How many of the nearest heights set a square's, weighted by the inverse square of their distance.
NEAREST_HEIGHTS = 3
# A station has no heights of its own, so it takes those of the tracks this near.
STATION_REACH_M = 250.0
# A bridge without heights is taken to be this far over the lowest ground under it, or level with the highest ground at its edge.
# Most cross a road, and trucks up to 13 feet 6 inches (4.1 m) must fit under.
GUESSED_CLEARANCE_M = 6.0
# A deck is the most common height among the returns in a square, in bins this deep.
BIN_M = 0.25
# With fewer returns than this, a square's height is its neighbors'.
MIN_RETURNS = 12
# The LiDAR's class for the surface of a bridge. It has it for most, and calls the rest unclassified.
BRIDGE_DECK = 17
# Without that label, at least this share of a square's returns must be at one height: a tree's are at many.
MIN_FLAT = 0.35
# Higher over the ground than the Delaware's bridges, and lower than their towers.
MAX_OVER_GROUND_M = 60.0
# Each height is the middle one of those this near, so that a train or a gantry doesn't make a step.
SMOOTH_M = 14.0
# Its class for returns off birds, haze, and the like.
NOISE = 7
SIMPLIFY_M = 0.3
MIN_PIECE_M2 = 2.0
# Fewer than these means a broken query: there were 1,912 bridges, 974 stations, and 11,433 heights on 2026-12-24.
MIN_ROWS = {"bridges.geojson": 1500, "stations.geojson": 700, "heights.geojson": 9000}


def to_m(coords: FloatArray) -> FloatArray:
    return np.column_stack([(coords[:, 0] - REF_LON) * M_PER_DEG_LON, (coords[:, 1] - REF_LAT) * M_PER_DEG])


def to_lonlat(coords: FloatArray) -> FloatArray:
    return np.column_stack([coords[:, 0] / M_PER_DEG_LON + REF_LON, coords[:, 1] / M_PER_DEG + REF_LAT])


def fetch(raw_dir: Path) -> None:
    raw_dir.mkdir(parents=True, exist_ok=True)
    for name, (dataset, where) in SOURCES.items():
        path = raw_dir / name
        if path.exists():
            continue
        query = urllib.parse.urlencode({"$where": where, "$limit": str(ROW_LIMIT)})
        with urllib.request.urlopen(f"{BASE_URL}/{dataset}.geojson?{query}", timeout=300) as response:
            data = response.read()
        partial = path.with_suffix(".part")
        partial.write_bytes(data)
        partial.rename(path)


@dataclass
class Outline:
    kind: str
    station: bool
    shape: shapely.Geometry
    # Its heights: `x, y, z` rows in meters.
    heights: list[tuple[float, float, float]] = field(default_factory=list)


def read_rows(path: Path) -> list[tuple[dict[str, str], shapely.Geometry]]:
    rows = []
    for feature in json.loads(path.read_text())["features"]:
        if feature["geometry"] is not None:
            rows.append((feature["properties"], shapely.transform(shapely.from_geojson(json.dumps(feature["geometry"])), to_m)))
    if not MIN_ROWS[path.name] <= len(rows) < ROW_LIMIT:
        raise RuntimeError(f"{len(rows)} rows in {path}, expected {MIN_ROWS[path.name]} to {ROW_LIMIT}")
    return rows


def read_outlines(raw_dir: Path) -> list[Outline]:
    outlines = []
    for name in ("bridges.geojson", "stations.geojson"):
        for properties, shape in read_rows(raw_dir / name):
            code = properties["feat_code"]
            outlines.append(Outline(KIND_OF[code], code == "2140", shapely.make_valid(shape)))
    return outlines


def assign_heights(outlines: list[Outline], points: FloatArray) -> int:
    """Give each height to the outline it's on, and return how many are on none.

    Where bridges cross, a height is on several outlines at once:
    it goes to the one whose own heights, on it alone, are nearest to it in elevation.
    """
    decks = [outline for outline in outlines if not outline.station]
    tree = shapely.STRtree([outline.shape for outline in decks])
    geometries = shapely.points(points[:, :2])
    on: dict[int, list[int]] = {}
    for point, deck in tree.query(geometries, predicate="dwithin", distance=POINT_SLACK_M).T.tolist():
        on.setdefault(point, []).append(deck)
    shared = []
    alone: dict[int, list[int]] = {}
    for point, found in on.items():
        if len(found) == 1:
            alone.setdefault(found[0], []).append(point)
        else:
            shared.append((point, found))
    trees = {deck: KDTree(points[own, :2]) for deck, own in alone.items()}

    def difference(point: int, deck: int) -> float:
        if deck not in trees:
            # Nothing to compare with: only if no other outline fits well.
            return 3.0
        _, nearest = trees[deck].query(points[point, :2])
        return abs(float(points[alone[deck][int(nearest)], 2] - points[point, 2]))

    for deck, own in alone.items():
        decks[deck].heights.extend(tuple(points[i]) for i in own)
    for point, found in shared:
        best = min(found, key=lambda deck: difference(point, deck))
        decks[best].heights.append(tuple(points[point]))
    return len(points) - len(on)


class Terrain:
    """The bare ground's elevation, from the terrain tiles."""

    def __init__(self, tiles_dir: Path) -> None:
        self.tiles_dir = tiles_dir
        self.tiles: dict[tuple[int, int], tef.DecodedTile | None] = {}

    def tile(self, tx: int, ty: int) -> tef.DecodedTile | None:
        if (tx, ty) not in self.tiles:
            path = self.tiles_dir / str(tf.TILE_ZOOM) / str(tx) / f"{ty}.bin"
            self.tiles[tx, ty] = tef.decode_tile(path.read_bytes()) if path.exists() else None
        return self.tiles[tx, ty]

    def at(self, points_m: FloatArray) -> FloatArray:
        """Elevations in meters, `NaN` where unknown."""
        lonlat = to_lonlat(points_m)
        x, y = tf.lonlat_to_units(lonlat[:, 0], lonlat[:, 1])
        out = np.full(len(points_m), np.nan)
        for i, (px, py) in enumerate(zip(x, y, strict=True)):
            tile = self.tile(int(px // tf.TILE_UNITS), int(py // tf.TILE_UNITS))
            found = None if tile is None else tef.elevation_at(tile, float(px), float(py))
            if found is not None:
                out[i] = found
        return out


def interpolate(heights: FloatArray, at: FloatArray) -> FloatArray:
    """Heights at points, from the nearest of the given ones, by the inverse square of their distance."""
    count = min(NEAREST_HEIGHTS, len(heights))
    distance, index = KDTree(heights[:, :2]).query(at, k=count)
    distance = distance.reshape(len(at), count)
    index = index.reshape(len(at), count)
    weight = 1 / np.maximum(distance, 0.1) ** 2
    result: FloatArray = (weight * heights[index, 2]).sum(axis=1) / weight.sum(axis=1)
    return result


def surface(z: FloatArray) -> float:
    """The most common height among a square's returns."""
    low = z.min()
    bins = ((z - low) / BIN_M).astype(np.int64)
    counts = np.bincount(bins)
    # Over three bins, so that a surface on the border of two isn't split.
    best = int(np.argmax(np.convolve(counts, np.ones(3, np.int64), "same")))
    return float(np.median(z[np.abs(bins - best) <= 1]))


def deck_heights(points: FloatArray, terrain: Terrain) -> FloatArray:
    """The height of the deck in each square, as rows of x, y, and z, from returns in the same meters with their classes.

    A square whose returns are mostly the ground's has the ground's height, so that a tree over a low bridge doesn't raise it.
    """
    if len(points) == 0:
        return np.zeros((0, 3))
    square = np.floor(points[:, :2] / CELL_M).astype(np.int64)
    order = np.lexsort((square[:, 1], square[:, 0]))
    square, points = square[order], points[order]
    starts = np.flatnonzero(np.any(np.diff(square, axis=0, prepend=square[:1] - 1) != 0, axis=1))
    middles = (square[starts] + 0.5) * CELL_M
    ground = np.nan_to_num(terrain.at(middles), nan=0.0)
    found = []
    for middle, floor, part in zip(middles, ground, np.split(points[:, 2:], starts[1:]), strict=True):
        z = part[part[:, 0] < floor + MAX_OVER_GROUND_M]
        labeled = z[z[:, 1] == BRIDGE_DECK]
        # The label leaves out the cars, railings, and wires.
        best = labeled if len(labeled) >= MIN_RETURNS else z
        if len(best) < MIN_RETURNS:
            continue
        height = surface(best[:, 0])
        if best is labeled or np.mean(np.abs(best[:, 0] - height) <= 1.5 * BIN_M) >= MIN_FLAT:
            found.append((*middle, height))
    heights = np.array(found, dtype=np.float64).reshape(-1, 3)
    if len(heights) == 0:
        return heights
    near = KDTree(heights[:, :2]).query_ball_point(heights[:, :2], SMOOTH_M)
    return np.column_stack([heights[:, :2], [np.median(heights[i, 2]) for i in near]])


def points_in(shape: shapely.Geometry, points: FloatArray) -> FloatArray:
    """The rows of `points`, sorted by x, that are within a shape."""
    west, south, east, north = shape.bounds
    first, end = np.searchsorted(points[:, 0], [west, np.nextafter(east, np.inf)])
    near = points[first:end]
    near = near[(near[:, 1] >= south) & (near[:, 1] <= north)]
    shapely.prepare(shape)
    return near[shapely.intersects_xy(shape, near[:, 0], near[:, 1])]


def polygons_of(shape: shapely.Geometry) -> list[shapely.Polygon]:
    return [part for part in shapely.get_parts(shape) if isinstance(part, shapely.Polygon)]


@dataclass
class Piece:
    kind: str
    top_m: float
    # The ground's elevation under it, or 0 over water.
    ground_m: float
    shape: shapely.Polygon
    # Its underside, for a beam. The app takes a deck to be as thick as its kind is.
    bottom_m: float | None = None


def cut(outline: Outline, heights: FloatArray | None, terrain: Terrain, walkway: Walkway | None = None) -> list[Piece]:
    """An outline's pieces, each at one height and off the ground, and no higher than a walkway beside them."""
    minx, miny, maxx, maxy = shapely.bounds(outline.shape)
    columns = np.arange(math.floor(minx / CELL_M), math.floor(maxx / CELL_M) + 1)
    rows = np.arange(math.floor(miny / CELL_M), math.floor(maxy / CELL_M) + 1)
    col, row = (grid.ravel() for grid in np.meshgrid(columns, rows))
    squares = shapely.box(col * CELL_M, row * CELL_M, (col + 1) * CELL_M, (row + 1) * CELL_M)
    shapely.prepare(outline.shape)
    squares = squares[shapely.intersects(outline.shape, squares)]
    cells = shapely.intersection(squares, outline.shape)
    cells = cells[shapely.area(cells) > 0]
    middles = shapely.get_coordinates(shapely.point_on_surface(cells))
    ground = terrain.at(middles)
    known = ~np.isnan(ground)
    if outline.kind == "foot" and known.any() and not known.all():
        # Past the city's edge. Footbridges are short, so the ground there is much like the nearest that's known, not the sea.
        ground[~known] = ground[known][KDTree(middles[known]).query(middles[~known])[1]]
    if heights is None:
        edge = terrain.at(shapely.get_coordinates(shapely.segmentize(outline.shape, CELL_M)))
        if np.isnan(ground).all() or np.isnan(edge).all():
            return []
        top = np.full(len(cells), max(np.nanmin(ground) + GUESSED_CLEARANCE_M, float(np.nanmax(edge))))
    else:
        top = interpolate(heights, middles)
    if walkway is not None:
        top = np.fmin(top, walkway.height_near(middles, BESIDE_M))
    top = np.round(top / HEIGHT_STEP_M) * HEIGHT_STEP_M
    # Ground that isn't known is off the city's edge, mostly water.
    raised = ~(top - ground < MIN_CLEARANCE_M)
    pieces = []
    for height in np.unique(top[raised]):
        same = raised & (top == height)
        under = np.maximum(np.nan_to_num(ground[same]), 0)
        joined = shapely.simplify(shapely.union_all(cells[same], grid_size=0.01), SIMPLIFY_M)
        pieces.extend(
            Piece(outline.kind, float(height), round(float(np.median(under)), 1), polygon)
            for polygon in polygons_of(shapely.make_valid(joined))
            if polygon.area >= MIN_PIECE_M2
        )
    return pieces


def rounded(piece: Piece) -> list[list[list[float]]]:
    """Its rings as `[lng, lat]` to about 10 cm, not closed."""
    return [
        [[round(float(lon), 6), round(float(lat), 6)] for lon, lat in to_lonlat(shapely.get_coordinates(ring))[:-1]]
        for ring in (piece.shape.exterior, *piece.shape.interiors)
    ]


def read_surveyed(raw_dir: Path) -> tuple[list[Outline], int, int]:
    """The outlines with their surveyed heights, how many heights there are, and how many are on no outline."""
    outlines = read_outlines(raw_dir)
    points = np.array(
        [[shape.x, shape.y, float(properties["elevation"]) * FEET] for properties, shape in read_rows(raw_dir / "heights.geojson")]
    )
    return outlines, len(points), assign_heights(outlines, points)


def bridges_with_walkways(outlines: list[Outline], walkways: npt.NDArray[np.object_]) -> list[tuple[list[Outline], shapely.Geometry]]:
    """The surveyed bridges with enough of a walkway on them, and those walkways.

    Outlines overlap where a bridge meets its approaches or has two levels, so those that do are together: what's there is put in once.
    """
    tree = shapely.STRtree(walkways)
    found = []
    for outline in outlines:
        if outline.kind != "foot" and not outline.station and outline.heights:
            on = shapely.intersection(shapely.union_all(walkways[tree.query(outline.shape, predicate="intersects")]), outline.shape)
            if on.length >= MIN_WALKWAY_M:
                found.append((outline, on))
    shapes = [outline.shape for outline, _ in found]
    left, right = shapely.STRtree(shapes).query(shapes, predicate="intersects")
    count, group = connected_components(coo_array((np.ones(len(left)), (left, right)), shape=(len(found), len(found))), directed=False)
    groups = [[pair for pair, g in zip(found, group.tolist(), strict=True) if g == i] for i in range(count)]
    return [([outline for outline, _ in pairs], shapely.union_all([on for _, on in pairs])) for pairs in groups]


def structure(bridge: list[Outline], on: shapely.Geometry, returns: FloatArray, terrain: Terrain) -> tuple[Walkway | None, list[Piece]]:
    """The walkways `on` a bridge of these outlines, and the pieces for them and what's over them, given all the LiDAR's returns, noise too."""
    here = points_in(shapely.intersection(shapely.union_all([outline.shape for outline in bridge]), shapely.buffer(on, REACH_M)), returns)

    def surveyed(at: FloatArray) -> FloatArray:
        """The lowest height there, since a bridge's walkway is on its lower level where there are two."""
        result = np.full(len(at), np.nan)
        for outline in bridge:
            inside = shapely.dwithin(outline.shape, shapely.points(at), POINT_SLACK_M)
            if inside.any():
                result[inside] = np.fmin(result[inside], interpolate(np.array(outline.heights), at[inside]))
        return result

    walkway = find_walkway(on, here, surveyed)
    if walkway is None:
        return None, []

    def piece(kind: str, top: float, shape: shapely.Polygon, bottom: float | None = None) -> Piece:
        ground = float(np.nan_to_num(terrain.at(shapely.get_coordinates(shapely.point_on_surface(shape))))[0])
        return Piece(kind, top, round(max(ground, 0.0), 1), shape, bottom)

    strips = [
        piece("foot", height, part)
        for height, shape in walkway.strips(HEIGHT_STEP_M)
        for part in polygons_of(shapely.make_valid(shapely.simplify(shape, SIMPLIFY_M)))
        if part.area >= MIN_PIECE_M2
    ]
    strips = [strip for strip in strips if strip.top_m - strip.ground_m >= MIN_CLEARANCE_M]
    return walkway, strips + [piece("beam", top, shape, bottom) for bottom, top, shape in beams(here, walkway, direction(max(bridge, key=lambda outline: outline.shape.area).shape))]


def without(pieces: list[Piece], taken: list[Piece]) -> list[Piece]:
    """Roads' pieces with the walkways' at their level cut out of them."""
    tree = shapely.STRtree([piece.shape for piece in taken])
    left = []
    for piece in pieces:
        crossing = [taken[i] for i in tree.query(piece.shape, predicate="intersects").tolist()]
        near = [other.shape for other in crossing if abs(other.top_m - piece.top_m) <= SAME_LEVEL_M]
        rest = shapely.difference(piece.shape, shapely.union_all(near)) if near else piece.shape
        left.extend(replace(piece, shape=part) for part in polygons_of(rest) if part.area >= MIN_PIECE_M2)
    return left


def read_returns(lidar_dir: Path) -> FloatArray:
    """The LiDAR's returns on bridges, from `nyc_deck_lidar.py`: x, y, and z in the same meters, and the class, sorted by x.

    Those labeled as noise are left in, since many bridges' towers and trusses are.
    """
    points = np.concatenate([np.load(path) for path in sorted(lidar_dir.glob("*.npy"))])
    to_degrees = Transformer.from_crs(2263, 4326, always_xy=True)
    points[:, :2] = to_m(np.column_stack(to_degrees.transform(points[:, 0], points[:, 1])))
    return points[np.argsort(points[:, 0])]


def seen_heights(outline: Outline, returns: FloatArray, terrain: Terrain) -> FloatArray | None:
    """A deck's heights from the LiDAR, or `None` if it has none labeled as a bridge's there: it may have been built since."""
    on = points_in(outline.shape, returns)
    on = on[on[:, 3] != NOISE]
    if np.count_nonzero(on[:, 3] == BRIDGE_DECK) < MIN_RETURNS:
        return None
    heights = deck_heights(on, terrain)
    return heights if len(heights) > 0 else None


def build(raw_dir: Path, terrain: Terrain, returns: FloatArray, walkways: npt.NDArray[np.object_]) -> list[Piece]:
    outlines, count, off = read_surveyed(raw_dir)
    # By outline, as each is only itself.
    walkway_of: dict[int, Walkway] = {}
    rail = np.array([height for outline in outlines if outline.kind == "rail" for height in outline.heights])
    rail_tree = KDTree(rail[:, :2])
    counts: Counter[str] = Counter()
    pieces = []
    strips: list[Piece] = []
    for bridge, on in bridges_with_walkways(outlines, walkways):
        walkway, over = structure(bridge, on, returns, terrain)
        counts["bridges with a walkway from LiDAR" if walkway is not None else "bridges with a walkway, but no LiDAR"] += 1
        if walkway is not None:
            walkway_of.update((id(outline), walkway) for outline in bridge)
        strips.extend(piece for piece in over if piece.kind == "foot")
        pieces.extend(piece for piece in over if piece.kind == "beam")
    for outline in outlines:
        heights = np.array(outline.heights) if outline.heights else None
        if outline.station:
            near = rail_tree.query_ball_point(shapely.get_coordinates(outline.shape.centroid)[0], STATION_REACH_M)
            heights = rail[near] if near else None
        source = "guessed" if heights is None else "surveyed"
        if heights is None and not outline.station and (heights := seen_heights(outline, returns, terrain)) is not None:
            source = "from LiDAR"
        label = f"{'station' if outline.station else outline.kind} {source}"
        found = cut(outline, heights, terrain, walkway_of.get(id(outline)) if outline.kind == "road" else None)
        counts[label if found else f"{label}, on the ground"] += 1
        pieces.extend(found)
    print(f"{count} heights, {off} on no outline; outlines: {dict(sorted(counts.items()))}")
    print(f"{len(strips)} pieces of walkway, {sum(piece.kind == 'beam' for piece in pieces)} beams")
    return without([piece for piece in pieces if piece.kind == "road"], strips) + [piece for piece in pieces if piece.kind != "road"] + strips


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("raw_dir", type=Path)
    parser.add_argument("terrain_tiles", type=Path)
    parser.add_argument("lidar_dir", type=Path, help="from `nyc_deck_lidar.py`")
    parser.add_argument("walk_tiles", type=Path, help="from `walk_build.py`")
    parser.add_argument("out_dir", type=Path)
    args = parser.parse_args()
    fetch(args.raw_dir)
    pieces = build(args.raw_dir, Terrain(args.terrain_tiles), read_returns(args.lidar_dir), read_walkways(args.walk_tiles / str(tf.TILE_ZOOM), to_m))
    fetched = min((args.raw_dir / name).stat().st_mtime for name in SOURCES)
    document = {
        "format": "decks1",
        "source": {
            "datasets": sorted({"7sc8-jtbz", *(dataset for dataset, _ in SOURCES.values())}),
            "fetched": datetime.fromtimestamp(fetched, UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "datum": "NAVD88",
            **build_record(),
        },
        "kinds": KINDS,
        "decks": [
            [KINDS.index(piece.kind), piece.top_m, piece.ground_m, rounded(piece), *([] if piece.bottom_m is None else [piece.bottom_m])]
            for piece in pieces
        ],
    }
    args.out_dir.mkdir(parents=True, exist_ok=True)
    path = args.out_dir / "decks.json"
    path.write_text(json.dumps(document, separators=(",", ":")) + "\n")
    print(f"{len(pieces)} pieces, {sum(piece.shape.area for piece in pieces) / 1e6:.2f} km2, {path.stat().st_size / 1e6:.2f} MB")


if __name__ == "__main__":
    main()
