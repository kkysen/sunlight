"""Download NYC building footprints from NYC Open Data as CSV pages.

Dataset: "BUILDING" (`5zhs-2jue`) on https://data.cityofnewyork.us,
fetched through the SODA endpoint, `/resource/5zhs-2jue.csv`,
ordered by `doitt_id` and paged by keyset (`doitt_id > last`),
so a page that was already downloaded is skipped on a rerun.
`the_geom` arrives as WKT MULTIPOLYGON in EPSG:4326 (lon, lat).
"""

import argparse
import csv
import io
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

DATASET = "5zhs-2jue"
BASE_URL = f"https://data.cityofnewyork.us/resource/{DATASET}.csv"
FIELDS = ["doitt_id", "bin", "feature_code", "height_roof", "ground_elevation", "the_geom"]

# Large WKT strings exceed the csv module's default field limit.
csv.field_size_limit(sys.maxsize)


def fetch(params: dict[str, str]) -> str:
    url = BASE_URL + "?" + urllib.parse.urlencode(params)
    for attempt in range(5):
        try:
            with urllib.request.urlopen(url, timeout=300) as response:
                return response.read().decode("utf-8")
        except OSError as error:
            print(f"retry {attempt + 1} after {error}", flush=True)
            time.sleep(5 * (attempt + 1))
    raise RuntimeError(f"failed to fetch {url}")


def last_id(page: Path) -> int:
    with page.open(newline="", encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    return int(rows[-1]["doitt_id"])


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out_dir", type=Path, help="directory for `page-NNNN.csv` files")
    parser.add_argument("--page-size", type=int, default=50000)
    args = parser.parse_args()
    args.out_dir.mkdir(parents=True, exist_ok=True)

    after = -1
    index = 0
    total = 0
    while True:
        page = args.out_dir / f"page-{index:04d}.csv"
        if page.exists():
            after = last_id(page)
            index += 1
            continue
        text = fetch(
            {
                "$select": ",".join(FIELDS),
                "$where": f"doitt_id > {after}",
                "$order": "doitt_id",
                "$limit": str(args.page_size),
            }
        )
        rows = list(csv.DictReader(io.StringIO(text)))
        if not rows:
            break
        tmp = page.with_suffix(".part")
        tmp.write_text(text, encoding="utf-8")
        tmp.rename(page)
        after = int(rows[-1]["doitt_id"])
        total += len(rows)
        print(f"{page.name}: {len(rows)} rows, last doitt_id {after}", flush=True)
        index += 1
        if len(rows) < args.page_size:
            break
    print(f"done: {index} pages, {total} new rows", flush=True)


if __name__ == "__main__":
    main()
