"""Download Philadelphia's building footprints, tree inventory, curbs, bridge outlines, and limits from the city's ArcGIS layers.

The footprints (`LI_BUILDING_FOOTPRINTS`) and trees (`ppr_tree_inventory_2026`) are written
as the CSV pages that `download.py` and `tree_download.py` write for New York,
so `build_tiles.py` and `tree_build.py` read both cities alike.
Pages are ordered by `objectid` and paged by keyset, so a page already downloaded is skipped on a rerun.
See `PHILLY.md`.
"""

import argparse
import csv
import json
import time
import urllib.parse
import urllib.request
from collections.abc import Callable
from pathlib import Path
from typing import TypedDict, cast

import shapely

BASE_URL = "https://services.arcgis.com/fLeGjb7u4uXqeF9q/arcgis/rest/services"
FOOTPRINTS = "LI_BUILDING_FOOTPRINTS"
TREES = "ppr_tree_inventory_2026"
LIMITS = "City_Limits"
# The land inside each block's curbs, sidewalks included.
CURBS = "Curbs_No_Cartways"
PLANIMETRIC = "PLANIMETRIC_2015"
# Outlines of road bridges, elevated rail, and footbridges.
DECKS = "fcode in (1200, 1210, 1220)"
# Penn's Landing's platforms (by `bin`), which are listed as buildings of 4 and 1 hectares, but are the ground people walk on.
NOT_BUILDINGS = ("3998000", "1508325")
# The server's limit.
PAGE_SIZE = 2000

type Value = str | int | float | None
type Row = dict[str, str]


class Feature(TypedDict):
    properties: dict[str, Value]
    geometry: dict[str, object] | None


def fetch(layer: str, where: str, fields: str) -> list[Feature]:
    query = urllib.parse.urlencode(
        {
            "where": where,
            "outFields": fields,
            "orderByFields": "objectid",
            "resultRecordCount": str(PAGE_SIZE),
            "outSR": "4326",
            "f": "geojson",
        }
    )
    url = f"{BASE_URL}/{layer}/FeatureServer/0/query?{query}"
    for attempt in range(5):
        try:
            with urllib.request.urlopen(url, timeout=300) as response:
                document: dict[str, object] = json.loads(response.read())
            # The server reports errors as JSON with status 200.
            if "features" in document:
                return cast(list[Feature], document["features"])
            print(f"retry {attempt + 1} after {document}", flush=True)
        except OSError as error:
            print(f"retry {attempt + 1} after {error}", flush=True)
        time.sleep(5 * (attempt + 1))
    raise RuntimeError(f"failed to fetch {url}")


def text(value: Value) -> str:
    return "" if value is None else str(value)


def roof_height(approx_ft: Value, max_ft: Value) -> str:
    """A building's roof height in feet.

    `approx_hgt` is the height of its main roof.
    `max_hgt` is its highest point, such as a spire (548 feet on City Hall, whose roof is at 170),
    so it only stands in where the main roof's is missing.
    """
    for height in (approx_ft, max_ft):
        if isinstance(height, int | float) and height > 0:
            return str(height)
    return ""


def footprint_row(feature: Feature) -> Row:
    p = feature["properties"]
    geometry = feature["geometry"]
    return {
        "doitt_id": text(p["objectid"]),
        "bin": text(p["bin"]),
        "feature_code": text(p["fcode"]),
        # Without a height, a building is left out.
        "height_roof": "" if text(p["bin"]) in NOT_BUILDINGS else roof_height(p["approx_hgt"], p["max_hgt"]),
        "ground_elevation": text(p["base_elevation"]),
        "the_geom": "" if geometry is None else shapely.to_wkt(shapely.from_geojson(json.dumps(geometry)), rounding_precision=8),
    }


def curb_row(feature: Feature) -> Row:
    geometry = feature["geometry"]
    return {
        "objectid": text(feature["properties"]["OBJECTID"]),
        "the_geom": "" if geometry is None else shapely.to_wkt(shapely.from_geojson(json.dumps(geometry)), rounding_precision=8),
    }


def latin_name(name: str) -> str:
    """`PLATANUS X ACERIFOLIA - LONDON PLANETREE` as New York writes it: `Platanus x acerifolia - London planetree`."""
    latin, _, common = name.partition(" - ")
    return f"{' '.join(latin.split()).capitalize()} - {common.capitalize()}"


def tree_row(feature: Feature) -> Row:
    p = feature["properties"]
    return {
        "objectid": text(p["objectid"]),
        "dbh": text(p["tree_dbh"]),
        "genusspecies": latin_name(text(p["tree_name"])),
        "tpcondition": "",
        "geometry": f"POINT ({p['loc_x']} {p['loc_y']})" if p["loc_x"] and p["loc_y"] else "",
    }


def last_id(page: Path, key: str) -> int:
    with page.open(newline="", encoding="utf-8") as f:
        return int(list(csv.DictReader(f))[-1][key])


def download(out_dir: Path, layer: str, fields: str, key: str, to_row: Callable[[Feature], Row]) -> None:
    csv.field_size_limit(1 << 30)
    out_dir.mkdir(parents=True, exist_ok=True)
    after = -1
    index = 0
    while True:
        page = out_dir / f"page-{index:04d}.csv"
        if page.exists():
            after = last_id(page, key)
            index += 1
            continue
        rows = [to_row(feature) for feature in fetch(layer, f"objectid > {after}", fields)]
        if not rows:
            break
        partial = page.with_suffix(".part")
        with partial.open("w", newline="", encoding="utf-8") as f:
            writer = csv.DictWriter(f, list(rows[0]))
            writer.writeheader()
            writer.writerows(rows)
        partial.rename(page)
        after = int(rows[-1][key])
        index += 1
        if index % 20 == 0:
            print(f"{layer}: {index} pages, last objectid {after}", flush=True)
    print(f"{layer}: done, {index} pages", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out_dir", type=Path, help="gets `buildings/`, `trees/`, `curbs/`, `limits.geojson`, and `decks.geojson`")
    args = parser.parse_args()
    args.out_dir.mkdir(parents=True, exist_ok=True)
    limits = [feature["geometry"] for feature in fetch(LIMITS, "1=1", "objectid")]
    outline = shapely.union_all([shapely.from_geojson(json.dumps(geometry)) for geometry in limits if geometry])
    (args.out_dir / "limits.geojson").write_text(shapely.to_geojson(outline) + "\n")
    # Far fewer than fit in one page.
    decks = fetch(PLANIMETRIC, DECKS, "OBJECTID,FCODE")
    if not 1400 <= len(decks) < PAGE_SIZE:
        raise RuntimeError(f"{len(decks)} bridge outlines, where there were 1,476 on 2026-12-26")
    (args.out_dir / "decks.geojson").write_text(json.dumps({"type": "FeatureCollection", "features": decks}) + "\n")
    download(args.out_dir / "curbs", CURBS, "OBJECTID", "objectid", curb_row)
    download(args.out_dir / "trees", TREES, "objectid,tree_name,tree_dbh,loc_x,loc_y", "objectid", tree_row)
    download(
        args.out_dir / "buildings",
        FOOTPRINTS,
        "objectid,bin,fcode,base_elevation,approx_hgt,max_hgt",
        "doitt_id",
        footprint_row,
    )


if __name__ == "__main__":
    main()
