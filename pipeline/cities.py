"""What differs between the cities the pipeline builds: their sources, outlines, and grids.

Each city's tiles are built on their own, and `merge_cities.py` joins them into the one map that's served.
"""

import argparse
from dataclasses import dataclass


@dataclass(frozen=True)
class City:
    name: str
    # For tolerances in meters.
    lat: float
    # Each layer's source, for its manifest: the dataset, then its URL.
    buildings: tuple[str, str]
    terrain: tuple[str, str]
    trees: tuple[str, str]
    # What the trees outside the inventory come from.
    canopy: str
    # The OpenStreetMap relations of the city and of its parts.
    relation: int
    parts: dict[int, str]
    # A loose box around the city (west, south, east, north), to skip the rest of its state before the exact boundary test.
    bbox: tuple[float, float, float, float]
    # The state plane, in US survey feet, that the LiDAR is rasterized on.
    epsg: int


NYC = City(
    name="New York",
    lat=40.7,
    buildings=("NYC Open Data BUILDING (5zhs-2jue)", "https://data.cityofnewyork.us/d/5zhs-2jue"),
    terrain=(
        "NYC TopoBathymetric 2017 bare-earth DEM, via NYS ITS ImageServer NYC_TopoBathymetric_2017_1_meter",
        "https://elevation.its.ny.gov/arcgis/rest/services/NYC_TopoBathymetric_2017_1_meter/ImageServer",
    ),
    trees=("NYC Parks Forestry Tree Points (hn5i-inap)", "https://data.cityofnewyork.us/d/hn5i-inap"),
    canopy="NYC 2017 Topobathymetric LiDAR (7sc8-jtbz) and Land Cover (he6d-2qns)",
    relation=175905,
    parts={
        8398124: "Manhattan",
        9691750: "Brooklyn",
        9691819: "Queens",
        9691916: "Bronx",
        9691948: "Staten Island",
    },
    bbox=(-74.30, 40.45, -73.65, 40.95),
    epsg=2263,
)

PHILADELPHIA = City(
    name="Philadelphia",
    lat=40.0,
    buildings=("City of Philadelphia LI_BUILDING_FOOTPRINTS", "https://opendataphilly.org/datasets/building-footprints/"),
    terrain=("City of Philadelphia 2025 LiDAR DEM", "https://www.pasda.psu.edu/uci/DataSummary.aspx?dataset=7161"),
    trees=(
        "Philadelphia Parks & Recreation Tree Inventory 2026",
        "https://opendataphilly.org/datasets/philadelphia-tree-inventory/",
    ),
    canopy="City of Philadelphia 2022 LiDAR (NOAA 9848) and 2018 Land Cover (PASDA 1587)",
    relation=188022,
    parts={188022: "Philadelphia"},
    bbox=(-75.30, 39.85, -74.94, 40.15),
    epsg=2272,
)

CITIES = {"nyc": NYC, "philly": PHILADELPHIA}


def add_city_argument(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--city", choices=sorted(CITIES), default="nyc", help="default nyc")
