"""Download New York's roads and sidewalks from its planimetric survey, and make the land inside each block's curbs from them.

The city has no layer like Philadelphia's `Curbs_No_Cartways`, but its roads' outlines run along the curbs,
so what they leave between them are the blocks.
Writes `<out_dir>/roads/` and `<out_dir>/sidewalks/` as downloaded, and `<out_dir>/curbs/`, all as CSV pages with `the_geom`,
for `walk_build.py --curbs` and `--sidewalks`. Pages already downloaded are skipped on a rerun. See `WALK.md`.
"""

import argparse
import csv
import time
import urllib.parse
import urllib.request
from pathlib import Path

import numpy as np
import numpy.typing as npt
import shapely

BASE_URL = "https://data.cityofnewyork.us/resource"
ROADS = "i36f-5ih7"
SIDEWALKS = "52n9-sdep"
# Those beside streets, not the paths through parks and campuses, which OpenStreetMap has.
STREET_SIDEWALK = "380000"
# All but driveways, which sidewalks go across.
ROAD = "sub_code in ('350000', '350010', '350020')"
PAGE_ROWS = 20_000
# Roads and their intersections are separate polygons, with slivers between some of them, in meters.
SLIVER_M = 0.3
# The outlines have a point every few centimeters around their curves.
SIMPLIFY_M = 0.1
# The blocks at the city's edge go this far past the last road, in meters.
MARGIN_M = 200.0
M_PER_DEG = 111_195.0


def download(dataset: str, where: str, out_dir: Path) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    index = 0
    while True:
        page = out_dir / f"page-{index:04d}.csv"
        if not page.exists():
            query = {"$select": "source_id,the_geom", "$where": where, "$order": "source_id", "$limit": PAGE_ROWS, "$offset": index * PAGE_ROWS}
            fetch(f"{BASE_URL}/{dataset}.csv?{urllib.parse.urlencode(query)}", page)
        if len(rows(page)) < PAGE_ROWS:
            break
        index += 1
    print(f"{dataset}: {index + 1} pages", flush=True)


def fetch(url: str, page: Path) -> None:
    partial = page.with_suffix(".part")
    for attempt in range(5):
        try:
            with urllib.request.urlopen(url, timeout=300) as response:
                partial.write_bytes(response.read())
            partial.rename(page)
            return
        except OSError as error:
            print(f"retry {attempt + 1} after {error}", flush=True)
            time.sleep(5 * (attempt + 1))
    raise RuntimeError(f"failed to fetch {url}")


def rows(page: Path) -> list[str]:
    csv.field_size_limit(1 << 30)
    with page.open(newline="", encoding="utf-8") as f:
        return [row["the_geom"] for row in csv.DictReader(f)]


def blocks(roads: npt.NDArray[np.object_]) -> list[shapely.Polygon]:
    """The land between roads, given in meters."""
    road = shapely.union_all(shapely.buffer(shapely.simplify(roads, SIMPLIFY_M), SLIVER_M, join_style="mitre"))
    west, south, east, north = road.bounds
    land = shapely.box(west - MARGIN_M, south - MARGIN_M, east + MARGIN_M, north + MARGIN_M).difference(road)
    # Back out to the curb, a block at a time, which is much quicker than all the roads at once.
    grown = shapely.buffer(shapely.get_parts(land), SLIVER_M, join_style="mitre")
    return [part for part in shapely.get_parts(grown) if isinstance(part, shapely.Polygon)]


def write_blocks(roads_dir: Path, curbs_dir: Path, lat: float) -> None:
    """Make the land between the roads in some CSV pages, as one page, given the city's latitude."""
    wkt = [text for page in sorted(roads_dir.glob("page-*.csv")) for text in rows(page) if text]
    # As objects, since an array of text gives each the room of the longest.
    degrees = shapely.force_2d(shapely.from_wkt(np.array(wkt, dtype=object)))
    # Degrees of longitude are shorter than of latitude, by the cosine of the city's middle.
    scale = np.array([M_PER_DEG * np.cos(np.radians(lat)), M_PER_DEG])
    found = blocks(shapely.make_valid(shapely.transform(degrees, lambda c: c * scale)))
    curbs_dir.mkdir(exist_ok=True)
    with (curbs_dir / "page-0000.csv").open("w", newline="", encoding="utf-8") as f:
        writer = csv.writer(f)
        writer.writerow(["the_geom"])
        writer.writerows([shapely.to_wkt(shape, rounding_precision=8)] for shape in shapely.transform(found, lambda c: c / scale))
    print(f"{len(wkt)} roads, {len(found)} blocks")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out_dir", type=Path)
    args = parser.parse_args()
    download(ROADS, ROAD, args.out_dir / "roads")
    download(SIDEWALKS, f"sub_code='{STREET_SIDEWALK}'", args.out_dir / "sidewalks")
    write_blocks(args.out_dir / "roads", args.out_dir / "curbs", 40.7)


if __name__ == "__main__":
    main()
