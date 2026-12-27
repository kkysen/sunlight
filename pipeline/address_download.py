"""Download a city's address points, for `address_build.py`, as CSV pages with the columns of `COLUMNS`.

New York's are "AddressPoint" (`uf93-f8nk`) on NYC Open Data, Philadelphia's are `AIS_Address_Points`, one of the city's ArcGIS layers,
and DC's are "Address Points", one of its.
Pages are ordered by `objectid` and paged by keyset, so a page already downloaded is skipped on a rerun.
See `PLACES.md`.
"""

import argparse
import csv
import io
import json
import time
import urllib.parse
import urllib.request
from collections.abc import Callable
from pathlib import Path
from typing import cast

import shapely

import arcgis

NYC_URL = "https://data.cityofnewyork.us/resource/uf93-f8nk.csv"
PHILLY_URL = "https://services.arcgis.com/fLeGjb7u4uXqeF9q/arcgis/rest/services/AIS_Address_Points/FeatureServer/0/query"
DC_LAYER = "https://maps2.dcgis.dc.gov/dcgis/rest/services/DCGIS_DATA/Location_WebMercator/MapServer/0"
# The most rows that each server gives at once.
NYC_PAGE = 50_000
PHILLY_PAGE = 2000
BOROUGHS = {"1": "Manhattan", "2": "Bronx", "3": "Brooklyn", "4": "Queens", "5": "Staten Island"}
# `high` is the last number of a building with several, when `number` is its first.
COLUMNS = ["objectid", "number", "suffix", "high", "street", "zip", "area", "lng", "lat"]

type Row = dict[str, str]


def fetch(url: str, query: dict[str, str]) -> bytes:
    full = f"{url}?{urllib.parse.urlencode(query)}"
    for attempt in range(5):
        try:
            with urllib.request.urlopen(full, timeout=300) as response:
                return cast(bytes, response.read())
        except OSError as error:
            print(f"retry {attempt + 1} after {error}", flush=True)
        time.sleep(5 * (attempt + 1))
    raise RuntimeError(f"failed to fetch {full}")


def nyc_page(after: int) -> list[Row]:
    text = fetch(NYC_URL, {
        "$select": "objectid,house_number,house_number_suffix,house_number_range,full_street_name,zipcode,boroughcode,the_geom",
        "$where": f"objectid > {after}",
        "$order": "objectid",
        "$limit": str(NYC_PAGE),
    }).decode()
    rows = []
    for row in csv.DictReader(io.StringIO(text)):
        lng, lat = row["the_geom"].removeprefix("POINT (").removesuffix(")").split()
        rows.append({
            "objectid": row["objectid"], "number": row["house_number"], "suffix": row["house_number_suffix"], "high": row["house_number_range"],
            "street": row["full_street_name"], "zip": row["zipcode"], "area": BOROUGHS[row["boroughcode"]], "lng": lng, "lat": lat,
        })
    return rows


def philly_page(after: int) -> list[Row]:
    document: dict[str, object] = json.loads(fetch(PHILLY_URL, {
        "where": f"objectid > {after}",
        "outFields": "objectid,address,address_suffix,address_high,street_predir,street_name,street_suffix,street_postdir,zip_code",
        "orderByFields": "objectid",
        "resultRecordCount": str(PHILLY_PAGE),
        "outSR": "4326",
        "f": "geojson",
    }))
    # The server reports errors as JSON with status 200.
    if "features" not in document:
        raise RuntimeError(f"after {after}: {document}")
    rows = []
    for feature in cast(list[dict[str, dict[str, object]]], document["features"]):
        p = {key: "" if value is None else str(value) for key, value in feature["properties"].items()}
        lng, lat = cast(list[float], feature["geometry"]["coordinates"]) if feature["geometry"] else ("", "")
        street = " ".join(p[key] for key in ("street_predir", "street_name", "street_suffix", "street_postdir") if p[key])
        rows.append({
            "objectid": p["objectid"], "number": p["address"], "suffix": p["address_suffix"], "high": p["address_high"],
            "street": street, "zip": p["zip_code"], "area": "", "lng": str(lng), "lat": str(lat),
        })
    return rows


def dc_page(after: int) -> list[Row]:
    rows = []
    fields = "OBJECTID,ADDRESS_NUMBER,ADDRESS_NUMBER_SUFFIX,STREET_NAME,STREET_TYPE,QUADRANT,ZIPCODE"
    for feature in arcgis.fetch(DC_LAYER, f"OBJECTID > {after} AND STATUS = 'ACTIVE'", fields):
        p = {key: arcgis.text(value) for key, value in feature["properties"].items()}
        point = shapely.from_geojson(json.dumps(feature["geometry"])) if feature["geometry"] else None
        # The quadrant is part of the name: there are four of many corners.
        street = " ".join(p[key] for key in ("STREET_NAME", "STREET_TYPE", "QUADRANT") if p[key])
        rows.append({
            "objectid": p["OBJECTID"], "number": p["ADDRESS_NUMBER"], "suffix": p["ADDRESS_NUMBER_SUFFIX"], "high": "",
            "street": street, "zip": p["ZIPCODE"], "area": "",
            "lng": "" if point is None else str(point.x), "lat": "" if point is None else str(point.y),
        })
    return rows


PAGES: dict[str, Callable[[int], list[Row]]] = {"nyc": nyc_page, "philly": philly_page, "dc": dc_page}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("city", choices=sorted(PAGES))
    parser.add_argument("out_dir", type=Path)
    args = parser.parse_args()
    page = PAGES[args.city]
    args.out_dir.mkdir(parents=True, exist_ok=True)
    after = total = 0
    while True:
        path = args.out_dir / f"{after:09d}.csv"
        if path.exists():
            with path.open(newline="") as file:
                rows: list[Row] = list(csv.DictReader(file))
        else:
            rows = page(after)
            if not rows:
                break
            partial = path.with_suffix(".partial")
            with partial.open("w", newline="") as file:
                writer = csv.DictWriter(file, COLUMNS)
                writer.writeheader()
                writer.writerows(rows)
            partial.rename(path)
        after = int(rows[-1]["objectid"])
        total += len(rows)
        print(f"{total} addresses", flush=True)


if __name__ == "__main__":
    main()
