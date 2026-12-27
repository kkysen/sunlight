"""Download Philadelphia's building footprints, tree inventory, curbs, bridge outlines, and limits from the city's ArcGIS layers.

The footprints (`LI_BUILDING_FOOTPRINTS`) and trees (`ppr_tree_inventory_2026`) are written
as the CSV pages that `download.py` and `tree_download.py` write for New York,
so `build_tiles.py` and `tree_build.py` read both cities alike.
See `PHILLY.md`.
"""

import argparse
import json
from pathlib import Path

import shapely

from arcgis import PAGE_SIZE, Feature, Row, Value, download, fetch, text, wkt

BASE_URL = "https://services.arcgis.com/fLeGjb7u4uXqeF9q/arcgis/rest/services"


def layer(name: str) -> str:
    return f"{BASE_URL}/{name}/FeatureServer/0"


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
    return {
        "doitt_id": text(p["objectid"]),
        "bin": text(p["bin"]),
        "feature_code": text(p["fcode"]),
        # Without a height, a building is left out.
        "height_roof": "" if text(p["bin"]) in NOT_BUILDINGS else roof_height(p["approx_hgt"], p["max_hgt"]),
        "ground_elevation": text(p["base_elevation"]),
        "the_geom": wkt(feature),
    }


def curb_row(feature: Feature) -> Row:
    return {
        "objectid": text(feature["properties"]["OBJECTID"]),
        "the_geom": wkt(feature),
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


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out_dir", type=Path, help="gets `buildings/`, `trees/`, `curbs/`, `limits.geojson`, and `decks.geojson`")
    args = parser.parse_args()
    args.out_dir.mkdir(parents=True, exist_ok=True)
    limits = [feature["geometry"] for feature in fetch(layer(LIMITS), "1=1", "objectid")]
    outline = shapely.union_all([shapely.from_geojson(json.dumps(geometry)) for geometry in limits if geometry])
    (args.out_dir / "limits.geojson").write_text(shapely.to_geojson(outline) + "\n")
    # Far fewer than fit in one page.
    decks = fetch(layer(PLANIMETRIC), DECKS, "OBJECTID,FCODE")
    if not 1400 <= len(decks) < PAGE_SIZE:
        raise RuntimeError(f"{len(decks)} bridge outlines, where there were 1,476 on 2026-12-26")
    (args.out_dir / "decks.geojson").write_text(json.dumps({"type": "FeatureCollection", "features": decks}) + "\n")
    download(args.out_dir / "curbs", layer(CURBS), "OBJECTID", "objectid", curb_row)
    download(args.out_dir / "trees", layer(TREES), "objectid,tree_name,tree_dbh,loc_x,loc_y", "objectid", tree_row)
    download(
        args.out_dir / "buildings",
        layer(FOOTPRINTS),
        "objectid,bin,fcode,base_elevation,approx_hgt,max_hgt",
        "doitt_id",
        footprint_row,
    )


if __name__ == "__main__":
    main()
