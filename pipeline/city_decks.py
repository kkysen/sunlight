"""Build the decks of a city's bridges and elevated tracks, as `deck_build.py` does New York's.

The outlines are the city's planimetric survey's, and OpenStreetMap's for what has been built or rebuilt since, or was left out.
Neither has heights, so they come from the LiDAR's returns within each outline (`copc_lidar.py`).
Writes `<out_dir>/decks.json`. See `DECKS.md`, `PHILLY.md`, and `DC.md`.
"""

import argparse
import json
import urllib.parse
import urllib.request
from collections import Counter
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

import numpy as np
import numpy.typing as npt
import shapely
from pyproj import Transformer

from build_record import build_record
from cities import CITIES
from deck_build import KINDS, Outline, Terrain, cut, deck_heights, points_in, polygons_of, rounded, to_lonlat, to_m

FloatArray = npt.NDArray[np.float64]

OSM_FILE = "osm_bridges.json"


@dataclass(frozen=True)
class Surveyed:
    # The planimetric survey's codes, as `FCODE` in `decks.geojson`.
    kind_of: dict[int, str]
    # The outlines' and heights' sources, for the output.
    datasets: list[str]


SURVEYED = {
    "philly": Surveyed({1200: "road", 1210: "rail", 1220: "foot"}, ["PLANIMETRIC_2015", "OpenStreetMap", "NOAA 9848"]),
    # It has one code for roads and railways.
    "dc": Surveyed({1500: "road", 1530: "foot"}, ["Bridge and Tunnel Entrances 2023", "OpenStreetMap", "NOAA 9492"]),
}


def osm_query(city: str) -> str:
    west, south, east, north = CITIES[city].bbox
    box = f"{south},{west},{north},{east}"
    return (
        "[out:json][timeout:180];("
        f'way[railway~"^(rail|subway|light_rail)$"][bridge][bridge!=no]({box});'
        f'way[highway][highway!~"^(construction|proposed|abandoned)$"][bridge][bridge!=no]({box});'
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


def fetch_osm(raw_dir: Path, city: str) -> list[dict[str, object]]:
    path = raw_dir / OSM_FILE
    if not path.exists():
        request = urllib.request.Request(
            "https://overpass-api.de/api/interpreter",
            data=urllib.parse.urlencode({"data": osm_query(city)}).encode(),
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


def read_outlines(raw_dir: Path, city: str, meters: bool = True) -> list[Outline]:
    """Every bridge's outline, in the local meters of `deck_build.py`, or in degrees."""
    outlines = []
    for feature in json.loads((raw_dir / "decks.geojson").read_text())["features"]:
        shape = shapely.transform(shapely.from_geojson(json.dumps(feature["geometry"])), to_m)
        outlines.append(Outline(SURVEYED[city].kind_of[feature["properties"]["FCODE"]], False, shapely.make_valid(shape)))
    limits = shapely.transform(shapely.from_geojson((raw_dir / "limits.geojson").read_text()), to_m)
    shapely.prepare(limits)
    surveyed = shapely.union_all([outline.shape for outline in outlines]).buffer(SLIVER_M)
    new: dict[str, list[shapely.Geometry]] = {kind: [] for kind in KINDS}
    for element in fetch_osm(raw_dir, city):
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


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("raw_dir", type=Path, help="from the city's download script")
    parser.add_argument("lidar_dir", type=Path, help="from `copc_lidar.py`")
    parser.add_argument("terrain_tiles", type=Path)
    parser.add_argument("out_dir", type=Path)
    parser.add_argument("--city", choices=sorted(SURVEYED), required=True)
    args = parser.parse_args()

    outlines = read_outlines(args.raw_dir, args.city)
    terrain = Terrain(args.terrain_tiles)
    points = np.concatenate([np.load(path) for path in sorted((args.lidar_dir / "decks").glob("*.npy"))])
    to_degrees = Transformer.from_crs(CITIES[args.city].epsg, 4326, always_xy=True)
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
            "datasets": SURVEYED[args.city].datasets,
            "fetched": datetime.fromtimestamp((args.raw_dir / OSM_FILE).stat().st_mtime, UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "datum": "NAVD88",
            **build_record(),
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
