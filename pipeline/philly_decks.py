"""Build the decks of Philadelphia's bridges and elevated tracks, as `deck_build.py` does New York's.

The outlines are the city's 2015 planimetric survey's, and OpenStreetMap's for what has been built or rebuilt since.
Neither has heights, so they come from the 2022 LiDAR's returns within each outline (`philly_lidar.py`).
Writes `<out_dir>/decks.json`. See `DECKS.md` and `PHILLY.md`.
"""

import argparse
import json
import urllib.parse
import urllib.request
from collections import Counter
from datetime import UTC, datetime
from pathlib import Path

import numpy as np
import numpy.typing as npt
import shapely
from pyproj import Transformer
from scipy.spatial import KDTree

from deck_build import CELL_M, KINDS, Outline, Terrain, cut, polygons_of, rounded, to_lonlat, to_m

FloatArray = npt.NDArray[np.float64]

# The planimetric survey's codes.
KIND_OF = {1200: "road", 1210: "rail", 1220: "foot"}
OSM_FILE = "osm_bridges.json"
OSM_BOX = "39.86,-75.29,40.14,-74.95"
OSM_QUERY = (
    "[out:json][timeout:180];("
    f'way[railway~"^(rail|subway|light_rail)$"][bridge][bridge!=no]({OSM_BOX});'
    f'way[highway][highway!~"^(construction|proposed|abandoned)$"][bridge][bridge!=no]({OSM_BOX});'
    ");out tags geom;"
)
FOOT = {"footway", "path", "steps", "cycleway", "pedestrian"}
RAIL = {"rail", "subway", "light_rail"}
LANE_M = 3.7
SHOULDER_M = 2.0
# Half the width of a track with the walkway beside it, and of a footbridge.
TRACK_HALF_M = 2.5
FOOT_HALF_M = 2.0
# Slivers beside a surveyed outline that aren't a bridge of their own.
MIN_NEW_M2 = 60.0
SLIVER_M = 1.0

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


def fetch_osm(raw_dir: Path) -> list[dict[str, object]]:
    path = raw_dir / OSM_FILE
    if not path.exists():
        request = urllib.request.Request(
            "https://overpass-api.de/api/interpreter",
            data=urllib.parse.urlencode({"data": OSM_QUERY}).encode(),
            headers={"User-Agent": "deck-map-build/1.0"},
        )
        with urllib.request.urlopen(request, timeout=300) as response:
            reply = response.read()
        # A query that ran out of time or memory still succeeds, with part of the bridges and a remark.
        if "remark" in (parsed := json.loads(reply)):
            raise RuntimeError(f"OpenStreetMap's bridges are incomplete: {parsed['remark']}")
        path.write_bytes(reply)
    elements: list[dict[str, object]] = json.loads(path.read_text(encoding="utf-8"))["elements"]
    return elements


def osm_width(tags: dict[str, str]) -> tuple[str, float]:
    """A bridge's kind, and half its width in meters."""
    # An old railway that's now a path or a road still says so.
    if tags.get("railway") in RAIL:
        return "rail", TRACK_HALF_M
    if tags["highway"] in FOOT:
        return "foot", FOOT_HALF_M
    lanes = tags.get("lanes", "")
    count = int(lanes) if lanes.isdigit() else 1 if tags["highway"].endswith("_link") else 2
    return "road", count * LANE_M / 2 + SHOULDER_M


def read_outlines(raw_dir: Path, meters: bool = True) -> list[Outline]:
    """Every bridge's outline, in the local meters of `deck_build.py`, or in degrees."""
    outlines = []
    for feature in json.loads((raw_dir / "decks.geojson").read_text())["features"]:
        shape = shapely.transform(shapely.from_geojson(json.dumps(feature["geometry"])), to_m)
        outlines.append(Outline(KIND_OF[feature["properties"]["FCODE"]], False, shapely.make_valid(shape)))
    limits = shapely.transform(shapely.from_geojson((raw_dir / "limits.geojson").read_text()), to_m)
    shapely.prepare(limits)
    surveyed = shapely.union_all([outline.shape for outline in outlines]).buffer(SLIVER_M)
    new: dict[str, list[shapely.Geometry]] = {kind: [] for kind in KINDS}
    for element in fetch_osm(raw_dir):
        tags = element["tags"]
        points = element["geometry"]
        assert isinstance(tags, dict) and isinstance(points, list)
        line = shapely.LineString(to_m(np.array([[p["lon"], p["lat"]] for p in points], dtype=np.float64)))
        if limits.intersects(line):
            kind, half = osm_width(tags)
            new[kind].append(line.buffer(half, cap_style="flat"))
    for kind, shapes in new.items():
        # Opened, to drop slivers along the surveyed outlines.
        added = shapely.union_all(shapes).difference(surveyed).buffer(-SLIVER_M).buffer(SLIVER_M)
        outlines += [Outline(kind, False, part) for part in polygons_of(added) if part.area >= MIN_NEW_M2]
    if not meters:
        for outline in outlines:
            outline.shape = shapely.transform(outline.shape, to_lonlat)
    return outlines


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


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("raw_dir", type=Path, help="from `philly_download.py`")
    parser.add_argument("lidar_dir", type=Path, help="from `philly_lidar.py`")
    parser.add_argument("terrain_tiles", type=Path)
    parser.add_argument("out_dir", type=Path)
    args = parser.parse_args()

    outlines = read_outlines(args.raw_dir)
    terrain = Terrain(args.terrain_tiles)
    points = np.concatenate([np.load(path) for path in sorted((args.lidar_dir / "decks").glob("*.npy"))])
    to_degrees = Transformer.from_crs(2272, 4326, always_xy=True)
    local = to_m(np.column_stack(to_degrees.transform(points[:, 0], points[:, 1])))
    # West to east, to find those in an outline without making a shape of each of the millions, which takes gigabytes.
    order = np.argsort(local[:, 0])
    points = np.column_stack([local[order], points[order, 2:]])
    counts: Counter[str] = Counter()
    pieces = []
    for outline in outlines:
        heights = deck_heights(points_in(outline.shape, points), terrain)
        if len(heights) == 0:
            counts[f"{outline.kind}, no returns"] += 1
            continue
        found = cut(outline, heights, terrain)
        counts[outline.kind if found else f"{outline.kind}, on the ground"] += 1
        pieces.extend(found)
    document = {
        "format": "decks1",
        "source": {
            "datasets": ["PLANIMETRIC_2015", "OpenStreetMap", "NOAA 9848"],
            "fetched": datetime.fromtimestamp((args.raw_dir / OSM_FILE).stat().st_mtime, UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "datum": "NAVD88",
        },
        "kinds": KINDS,
        "decks": [[KINDS.index(piece.kind), piece.top_m, piece.ground_m, rounded(piece)] for piece in pieces],
    }
    args.out_dir.mkdir(parents=True, exist_ok=True)
    path = args.out_dir / "decks.json"
    path.write_text(json.dumps(document, separators=(",", ":")) + "\n")
    print(f"outlines: {dict(sorted(counts.items()))}")
    print(f"{len(pieces)} pieces, {sum(piece.shape.area for piece in pieces) / 1e6:.2f} km2, {path.stat().st_size / 1e6:.2f} MB")


if __name__ == "__main__":
    main()
