"""Download Washington, DC's buildings, street trees, roads, sidewalks, bridge outlines, and limits from the city's ArcGIS layers.

Writes the same files as `philly_download.py`, with the `curbs/` made from the `roads/`, as `nyc_curbs.py` does, and `sidewalks/`. See `DC.md`.
"""

import argparse
import csv
import json
import time
import urllib.parse
import urllib.request
from pathlib import Path
from typing import TypedDict, cast

import shapely

from arcgis import PAGE_SIZE, Feature, Row, Value, download, fetch, text, wkt
from cities import DC
from nyc_curbs import write_blocks

MAPS = "https://maps2.dcgis.dc.gov/dcgis/rest/services/DCGIS_DATA"
PLANIMETRICS = f"{MAPS}/Planimetrics_2023/MapServer"
# The city's footprints of 2023, as solids, with heights from its LiDAR of March 2024.
BUILDINGS = (
    "https://services.arcgis.com/neT9SoYxizqTHZPH/arcgis/rest/services/3D_Buildings_2024_Maximum_Height_Web_Scene_WSL1/FeatureServer/0"
)
# The height of everything over the ground in the same LiDAR, for the buildings without one.
HEIGHTS = "https://imagery.dcgis.dc.gov/dcgis/rest/services/Lidar/nDSM_2024/ImageServer/getSamples"
SAMPLES = 500
# Lower than this is the ground, where a building isn't there anymore, or a wall or a deck.
MIN_ROOF_M = 2.0
TREES = f"{MAPS}/Urban_Tree_Canopy/MapServer/23"
BRIDGES = f"{PLANIMETRICS}/2"
ROADS = f"{PLANIMETRICS}/10"
# Roads and their intersections, not the driveways, alleys, and parking lots that sidewalks go across, nor the islands, which are land.
ROAD = "FEATURECODE in (1050, 1090)"
SIDEWALKS = f"{PLANIMETRICS}/11"
# Not crosswalks, stairs, or what's hidden under something.
SIDEWALK = "FEATURECODE = 1480"
LIMITS = f"{MAPS}/Administrative_Other_Boundaries_WebMercator/MapServer/10"
# Bridges and footbridges, without the ones hidden under others, and tunnels' entrances.
DECKS = "FEATURECODE in (1500, 1530)"
FEET = 0.3048


def roof_height(median_m: Value, max_m: Value) -> str:
    """A building's roof height in feet.

    The median of the heights on it is its main roof's; the highest includes spires and penthouses,
    so that only stands in where the median is missing, which is written as 0.
    """
    for height in (median_m, max_m):
        if isinstance(height, int | float) and height > 0:
            return f"{height / FEET:.2f}"
    return ""


def building_row(feature: Feature) -> Row:
    p = feature["properties"]
    return {
        "doitt_id": text(p["OBJECTID"]),
        "bin": "",
        "feature_code": "",
        # Without a height, a building is left out.
        "height_roof": roof_height(p["MEDIAN_Z"], p["MAX_Z"]),
        "ground_elevation": "",
        "the_geom": wkt(feature),
    }


class Sample(TypedDict):
    locationId: int
    value: str


def read_samples(request: urllib.request.Request) -> list[Sample]:
    for attempt in range(5):
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                document: dict[str, object] = json.loads(response.read())
            # The server reports errors as JSON with status 200.
            if "samples" in document:
                return cast(list[Sample], document["samples"])
            print(f"retry {attempt + 1} after {document}", flush=True)
        except OSError as error:
            print(f"retry {attempt + 1} after {error}", flush=True)
        time.sleep(5 * (attempt + 1))
    raise RuntimeError("failed to read the heights")


def sample_heights(points: list[shapely.Point]) -> list[float | None]:
    """The height over the ground at each point, in meters, where it's known."""
    found: list[float | None] = [None] * len(points)
    for start in range(0, len(points), SAMPLES):
        geometry = {"points": [[p.x, p.y] for p in points[start : start + SAMPLES]], "spatialReference": {"wkid": 4326}}
        query = {"geometry": json.dumps(geometry), "geometryType": "esriGeometryMultipoint", "returnFirstValueOnly": "true", "f": "json"}
        # It refuses Python's default name.
        request = urllib.request.Request(HEIGHTS, urllib.parse.urlencode(query).encode(), {"User-Agent": "terrain-map-build/1.0"})
        for sample in read_samples(request):
            if sample["value"] != "NoData":
                found[start + sample["locationId"]] = float(sample["value"])
    return found


def fill_heights(buildings_dir: Path) -> None:
    """Give the buildings without a height the one in the middle of each, in place."""
    for page in sorted(buildings_dir.glob("page-*.csv")):
        with page.open(newline="", encoding="utf-8") as f:
            rows: list[Row] = list(csv.DictReader(f))
        missing = [row for row in rows if row["height_roof"] == "" and row["the_geom"] != ""]
        if not missing:
            continue
        heights = sample_heights([shapely.point_on_surface(shapely.from_wkt(row["the_geom"])) for row in missing])
        filled = 0
        for row, height in zip(missing, heights, strict=True):
            if height is not None and height >= MIN_ROOF_M:
                row["height_roof"] = f"{height / FEET:.2f}"
                filled += 1
        partial = page.with_suffix(".part")
        with partial.open("w", newline="", encoding="utf-8") as f:
            writer = csv.DictWriter(f, list(rows[0]))
            writer.writeheader()
            writer.writerows(rows)
        partial.rename(page)
        print(f"{page.name}: {filled} of {len(missing)} missing heights found", flush=True)


def tree_row(feature: Feature) -> Row:
    p = feature["properties"]
    return {
        "objectid": text(p["OBJECTID"]),
        "dbh": text(p["DBH"]),
        "genusspecies": f"{text(p['SCI_NM'])} - {text(p['CMMN_NM'])}",
        "tpcondition": "",
        "geometry": wkt(feature),
    }


def shape_row(feature: Feature) -> Row:
    return {
        "objectid": text(feature["properties"]["OBJECTID"]),
        "the_geom": wkt(feature),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out_dir", type=Path, help="gets `buildings/`, `trees/`, `roads/`, `curbs/`, `sidewalks/`, `limits.geojson`, and `decks.geojson`")
    args = parser.parse_args()
    args.out_dir.mkdir(parents=True, exist_ok=True)
    limits = [feature["geometry"] for feature in fetch(LIMITS, "1=1", "OBJECTID")]
    outline = shapely.union_all([shapely.from_geojson(json.dumps(geometry)) for geometry in limits if geometry])
    (args.out_dir / "limits.geojson").write_text(shapely.to_geojson(outline) + "\n")
    decks = fetch(BRIDGES, DECKS, "OBJECTID,FEATURECODE")
    if not 300 <= len(decks) < PAGE_SIZE:
        raise RuntimeError(f"{len(decks)} bridge outlines, where there were 328 on 2026-12-27")
    # As `city_decks.py` reads Philadelphia's.
    features = [{**deck, "properties": {"FCODE": deck["properties"]["FEATURECODE"]}} for deck in decks]
    (args.out_dir / "decks.geojson").write_text(json.dumps({"type": "FeatureCollection", "features": features}) + "\n")
    download(args.out_dir / "trees", TREES, "OBJECTID,SCI_NM,CMMN_NM,DBH", "objectid", tree_row, "TBOX_STAT = 'Plant'")
    download(args.out_dir / "sidewalks", SIDEWALKS, "OBJECTID", "objectid", shape_row, SIDEWALK)
    download(args.out_dir / "roads", ROADS, "OBJECTID", "objectid", shape_row, ROAD)
    write_blocks(args.out_dir / "roads", args.out_dir / "curbs", DC.lat)
    download(
        args.out_dir / "buildings",
        BUILDINGS,
        "OBJECTID,MEDIAN_Z,MAX_Z",
        "doitt_id",
        building_row,
        extra={"multipatchOption": "xyFootprint"},
    )
    fill_heights(args.out_dir / "buildings")


if __name__ == "__main__":
    main()
