"""Download NYC Parks' Forestry Tree Points from NYC Open Data as CSV pages.

Dataset: "Forestry Tree Points" (`hn5i-inap`) on https://data.cityofnewyork.us,
NYC Parks' live tree inventory (updated every two weeks),
fetched through the SODA endpoint, `/resource/hn5i-inap.csv`,
ordered by `objectid` and paged by keyset (`objectid > last`),
so a page that was already downloaded is skipped on a rerun.

Only standing trees are fetched: `tpstructure` "Full"
(not retired, stumps, or shafts) and `tpcondition` not "Dead".
`geometry` arrives as WKT `POINT (lon lat)` in EPSG:4326.
"""

import argparse
import csv
import io
import time
import urllib.parse
import urllib.request
from pathlib import Path

DATASET = "hn5i-inap"
BASE_URL = f"https://data.cityofnewyork.us/resource/{DATASET}.csv"
FIELDS = ["objectid", "dbh", "genusspecies", "tpcondition", "geometry"]
WHERE = "tpstructure = 'Full' AND tpcondition != 'Dead'"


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
    return int(rows[-1]["objectid"])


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
                "$where": f"({WHERE}) AND objectid > {after}",
                "$order": "objectid",
                "$limit": str(args.page_size),
            }
        )
        rows = list(csv.DictReader(io.StringIO(text)))
        if not rows:
            break
        tmp = page.with_suffix(".part")
        tmp.write_text(text, encoding="utf-8")
        tmp.rename(page)
        after = int(rows[-1]["objectid"])
        total += len(rows)
        print(f"{page.name}: {len(rows)} rows, last objectid {after}", flush=True)
        index += 1
        if len(rows) < args.page_size:
            break
    print(f"done: {index} pages, {total} new rows", flush=True)


if __name__ == "__main__":
    main()
