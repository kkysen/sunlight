"""Read a city's ArcGIS layers, for `philly_download.py` and `dc_download.py`.

Each is written as the CSV pages that `download.py` and `tree_download.py` write for New York,
so `build_tiles.py` and `tree_build.py` read every city alike.
Pages are ordered by `objectid` and paged by keyset, so a page already downloaded is skipped on a rerun.
"""

import csv
import json
import time
import urllib.parse
import urllib.request
from collections.abc import Callable
from pathlib import Path
from typing import TypedDict, cast

import shapely

# The server's limit.
PAGE_SIZE = 2000

type Value = str | int | float | None
type Row = dict[str, str]


class Feature(TypedDict):
    properties: dict[str, Value]
    geometry: dict[str, object] | None


def fetch(layer: str, where: str, fields: str, extra: dict[str, str] | None = None) -> list[Feature]:
    """The first page of a layer's rows, given the layer's URL and any more of the query's parameters."""
    query = urllib.parse.urlencode(
        {
            "where": where,
            "outFields": fields,
            "orderByFields": "objectid",
            "resultRecordCount": str(PAGE_SIZE),
            "outSR": "4326",
            "f": "geojson",
            **(extra or {}),
        }
    )
    url = f"{layer}/query?{query}"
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


def wkt(feature: Feature) -> str:
    geometry = feature["geometry"]
    return "" if geometry is None else shapely.to_wkt(shapely.from_geojson(json.dumps(geometry)), rounding_precision=8)


def last_id(page: Path, key: str) -> int:
    with page.open(newline="", encoding="utf-8") as f:
        return int(list(csv.DictReader(f))[-1][key])


def download(
    out_dir: Path,
    layer: str,
    fields: str,
    key: str,
    to_row: Callable[[Feature], Row],
    where: str = "1=1",
    extra: dict[str, str] | None = None,
) -> None:
    """Write the rows of a layer that match, with the object's id as `key`."""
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
        rows = [to_row(feature) for feature in fetch(layer, f"objectid > {after} AND ({where})", fields, extra)]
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
            print(f"{out_dir.name}: {index} pages, last objectid {after}", flush=True)
    print(f"{out_dir.name}: done, {index} pages", flush=True)
