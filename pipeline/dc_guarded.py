"""Fill in the buildings and trees around the Capitol, the White House, and the Naval Observatory, which DC's own surveys leave out.

Its LiDAR of 2020, 2022, and 2024 has only bare ground there, and so do the heights and canopy made from it.
The federal survey of 2014 has them, so this reads just those places from NOAA's copy of it, and changes in place:

- `<raw_dir>/buildings/`: the heights of the buildings there that have none, or one of about nothing,
  and the Capitol's dome, as a page of its own,
- `<lidar_dir>/canopy/` and `<lidar_dir>/cover/`: the trees, within `AREAS`.

Run it after `dc_download.py` and `copc_lidar.py`, and before `build_tiles.py` and `canopy_crowns.py`.
Running it again changes nothing. See `DC.md`.
"""

import argparse
import csv
import tempfile
import time
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import numpy.typing as npt
import rasterio
import rasterio.features
import shapely
from laspy import CopcReader
from pyproj import Transformer

from arcgis import Row
from canopy_raster import CELL_FT, CELLS, FT, GROUND, TILE_FT, UNCLASSIFIED, heights_above_ground, save
from cities import DC
from copc_lidar import DOWNLOADS, FIELDS, LIDAR_EPSG, Survey, download, file_index, is_there, local_name, to_feet, wanted_nodes

SURVEY = Survey("laz/geoid18/4990/", "minmax_ncr2014_usgs_sandy_m4990.csv", 0.75, False)
# Where flight lines overlap, it has its own labels: unlabeled, and ground.
OVERLAP = {17: UNCLASSIFIED, 18: GROUND}
# Where the trees are missing, in feet (EPSG:2248), traced from where the 2020 survey's stop.
AREAS = {
    "Capitol": shapely.Polygon([
        (1307976, 446296), (1308826, 446296), (1308826, 446626), (1309506, 447276), (1311346, 447276), (1311346, 444076),
        (1310676, 444076), (1310676, 443756), (1308956, 443756), (1308396, 444576), (1307976, 444576),
    ]),
    "White House": shapely.box(1301126, 447466, 1302756, 449236),
    "Naval Observatory": shapely.Point(1293280, 457004).buffer(1030, quad_segs=32),
}
# Heights are missing farther than trees are, such as at the Capitol's power plant, a quarter of a mile south.
# Only buildings without one are filled in, so this can take in others.
HEIGHTS = shapely.union_all([shapely.box(1307976, 442600, 1311400, 447400), AREAS["White House"], AREAS["Naval Observatory"].buffer(50)])
# Lower than this is the ground, not a roof.
MIN_ROOF_FT = 6.0
# The share of a footprint that has to be under something, or it was built since, or is a yard or a wall.
MIN_COVERED = 0.5
# Trees' returns this near a building are its walls'.
WALL_FT = 4.0
# The middle of the Capitol's dome, and a circle around its drum, in meters.
DOME = (-77.009065, 38.889815)
DOME_RADIUS_M = 21.0
# A building has one height, so the dome is a stack of them, each narrower and this much taller, from just over the roof.
DOME_STEP_M = 4.0
DOME_FROM_M = 29.0
BUILDING_FIELDS = ["doitt_id", "bin", "feature_code", "height_roof", "ground_elevation", "the_geom"]
# Over any of the city's own.
DOME_ID = 900_000_001

type Tile = tuple[int, int]
# As `heights_above_ground` gives them, but the second for only the cells within `AREAS`, since whole tiles of it take gigabytes.
type Rasters = tuple[npt.NDArray[np.float32], npt.NDArray[np.uint8]]

# Each one's position, height, and label.
type Returns = tuple[npt.NDArray[np.float64], npt.NDArray[np.float64], npt.NDArray[np.float64], npt.NDArray[np.uint8]]


def tiles_of(area: shapely.Geometry) -> list[Tile]:
    west, south, east, north = (int(v // TILE_FT) for v in area.bounds)
    return [
        (x, y)
        for x in range(west, east + 1)
        for y in range(south, north + 1)
        if area.intersects(shapely.box(x * TILE_FT, y * TILE_FT, (x + 1) * TILE_FT, (y + 1) * TILE_FT))
    ]


def tile_transform(tile: Tile) -> rasterio.Affine:
    return rasterio.Affine(CELL_FT, 0, tile[0] * TILE_FT, 0, -CELL_FT, (tile[1] + 1) * TILE_FT)


def mask_of(shapes: list[shapely.Geometry], tile: Tile) -> npt.NDArray[np.bool_]:
    """The tile's cells with their middle in one of the shapes."""
    if not shapes:
        return np.zeros((CELLS, CELLS), bool)
    return rasterio.features.rasterize(shapes, (CELLS, CELLS), transform=tile_transform(tile)).astype(bool)


def files_of(within: shapely.Geometry) -> list[str]:
    return [name for name, box in file_index(SURVEY) if within.intersects(shapely.box(*box))]


def returns_of(names: list[str], laz_dir: Path, within: shapely.Geometry) -> Iterator[Returns]:
    """The returns around an area in the downloaded files, a part at a time, with the usual labels."""
    for name in names:
        with (laz_dir / local_name(name)).open("rb") as source:
            reader = CopcReader(source, decompression_selection=FIELDS)
            record = reader.header.point_format.size
            for node in wanted_nodes(reader, SURVEY.spacing_m, within):
                if not is_there(source, node, record):
                    continue
                points = reader._fetch_and_decompress_points_of_nodes([node])
                kind = np.asarray(points.classification).astype(np.uint8)
                for label, meaning in OVERLAP.items():
                    kind[kind == label] = meaning
                yield np.asarray(points.x), np.asarray(points.y), np.asarray(points.z), kind


def read_survey(area: shapely.Geometry, laz_dir: Path) -> dict[Tile, Rasters]:
    """The heights over the ground in 2014 in each tile that touches the area, downloading only the parts of files around it."""
    to_lidar = Transformer.from_crs(DC.epsg, LIDAR_EPSG, always_xy=True)
    within = shapely.transform(area, lambda c: np.column_stack(to_lidar.transform(c[:, 0], c[:, 1])))
    shapely.prepare(within)
    names = files_of(within)
    with ThreadPoolExecutor(DOWNLOADS) as pool:
        megabytes = sum(pool.map(lambda name: download(SURVEY, name, laz_dir, within), names))
    print(f"{len(names)} files of 2014, {megabytes} MB", flush=True)
    columns: list[Returns] = []
    for x, y, z, kind in returns_of(names, laz_dir, within):
        wanted = np.isin(kind, (GROUND, UNCLASSIFIED))
        columns.append((*to_feet(x[wanted], y[wanted], DC.epsg), z[wanted], kind[wanted]))
    east, north, z, kind = (np.concatenate(column) for column in zip(*columns, strict=True))
    rasters: dict[Tile, Rasters] = {}
    for x, y in tiles_of(area):
        top, hist = heights_above_ground(east - x * TILE_FT, north - y * TILE_FT, z, kind.astype(np.uint8))
        rasters[(x, y)] = top.astype(np.float32), hist[mask_of(list(AREAS.values()), (x, y))]
    return rasters


def roof_ft(shape: shapely.Geometry, rasters: dict[Tile, Rasters]) -> float | None:
    """The median height over the ground in a footprint, in feet, or `None` where there's mostly nothing."""
    heights = [rasters[tile][0][mask_of([shape], tile)] for tile in tiles_of(shape) if tile in rasters]
    inside = np.concatenate(heights) if heights else np.zeros(0)
    standing = inside[inside > 0]
    if len(inside) == 0 or len(standing) < MIN_COVERED * len(inside):
        return None
    return float(np.median(standing)) / FT


def needs_height(row: Row) -> bool:
    return row["the_geom"] != "" and (row["height_roof"] == "" or float(row["height_roof"]) < MIN_ROOF_FT)


def fill_buildings(buildings_dir: Path, rasters: dict[Tile, Rasters]) -> list[shapely.Geometry]:
    """Give the buildings in `HEIGHTS` with no height the one of 2014, in place, and return the footprints of all of them, in feet."""
    to_dc = Transformer.from_crs(4326, DC.epsg, always_xy=True)
    west, south, east, north = Transformer.from_crs(DC.epsg, 4326, always_xy=True).transform_bounds(*HEIGHTS.bounds)
    near = shapely.box(west, south, east, north)
    found: list[shapely.Geometry] = []
    missing = filled = 0
    for page in sorted(buildings_dir.glob("page-*.csv")):
        with page.open(newline="", encoding="utf-8") as f:
            rows: list[Row] = list(csv.DictReader(f))
        shapes = shapely.force_2d(shapely.from_wkt(np.array([row["the_geom"] or None for row in rows], object)))
        changed = False
        for row, lonlat, close in zip(rows, shapes, shapely.intersects(shapes, near), strict=True):
            if not close:
                continue
            shape = shapely.transform(lonlat, lambda c: np.column_stack(to_dc.transform(c[:, 0], c[:, 1])))
            if not HEIGHTS.intersects(shape):
                continue
            found.append(shape)
            if not needs_height(row):
                continue
            missing += 1
            height = roof_ft(shape, rasters)
            if height is not None:
                row["height_roof"] = f"{height:.2f}"
                filled += 1
                changed = True
        if changed:
            partial = page.with_suffix(".part")
            with partial.open("w", newline="", encoding="utf-8") as f:
                writer = csv.DictWriter(f, list(rows[0]))
                writer.writeheader()
                writer.writerows(rows)
            partial.rename(page)
    print(f"{filled} of {missing} missing heights found, of {len(found)} buildings", flush=True)
    return found


def dome_layers(points: npt.NDArray[np.float64]) -> list[tuple[shapely.Polygon, float]]:
    """A dome's outline at each step up it, and the height that its layer stands to, from its returns: x, y, and height over the ground."""
    layers: list[tuple[shapely.Polygon, float]] = []
    for above in np.arange(DOME_FROM_M, points[:, 2].max(), DOME_STEP_M):
        outline = shapely.convex_hull(shapely.multipoints(points[points[:, 2] >= above, :2]))
        if isinstance(outline, shapely.Polygon):
            # It narrows on the way up, so its outline here is right for half a step more, on average.
            layers.append((outline, float(above) + DOME_STEP_M / 2))
    return layers


def add_dome(buildings_dir: Path, laz_dir: Path) -> None:
    """Write the Capitol's dome as buildings, one inside another."""
    to_lidar = Transformer.from_crs(4326, LIDAR_EPSG, always_xy=True)
    middle = shapely.Point(*to_lidar.transform(*DOME))
    # As far as the ground beside the building, on the uphill side too.
    around = middle.buffer(100)
    x, y, z, kind = (np.concatenate(column) for column in zip(*returns_of(files_of(around), laz_dir, around), strict=True))
    away = np.hypot(x - middle.x, y - middle.y)
    ground = np.median(z[(kind == GROUND) & (away < 100)])
    dome = (kind == UNCLASSIFIED) & (away < DOME_RADIUS_M)
    layers = dome_layers(np.column_stack([x[dome], y[dome], z[dome] - ground]))
    with (buildings_dir / "page-dome.csv").open("w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, BUILDING_FIELDS)
        writer.writeheader()
        for i, (outline, height) in enumerate(layers):
            lonlat = shapely.transform(outline, lambda c: np.column_stack(to_lidar.transform(c[:, 0], c[:, 1], direction="INVERSE")))
            writer.writerow({"doitt_id": DOME_ID + i, "height_roof": f"{height / FT:.2f}", "the_geom": lonlat.wkt})
    print(f"a dome of {len(layers)} layers, {layers[-1][1]:.0f} m high, over ground at {ground:.1f} m", flush=True)


def fill_trees(lidar_dir: Path, rasters: dict[Tile, Rasters], buildings: list[shapely.Geometry]) -> None:
    """Replace the canopy within `AREAS` by what stood over the ground in 2014 outside the buildings, in place."""
    areas = shapely.union_all(list(AREAS.values()))
    walls = [building.buffer(WALL_FT) for building in buildings]
    tree = shapely.STRtree(walls)
    for tile in tiles_of(areas):
        name = f"{tile[0]}_{tile[1]}"
        inside = mask_of(list(AREAS.values()), tile)
        square = shapely.box(*(v * TILE_FT for v in tile), *((v + 1) * TILE_FT for v in tile))
        built = mask_of([walls[i] for i in tree.query(square).tolist()], tile)
        top, hist_inside = rasters[tile]
        cover_path = lidar_dir / "cover" / f"{name}.npy"
        cover = np.unpackbits(np.load(cover_path), axis=1).astype(bool)
        before = cover[inside].mean()
        cover[inside] = (top > 0)[inside] & ~built[inside]
        with np.load(lidar_dir / "canopy" / f"{name}.npz") as old:
            top = np.where(inside, top, old["top"] / 100)
            hist = old["hist"]
            hist[inside] = hist_inside
        np.save(cover_path, np.packbits(cover, axis=1))
        save(lidar_dir / "canopy" / f"{name}.npz", top, hist)
        print(f"{name}: canopy {before:.1%} -> {cover[inside].mean():.1%} of {inside.mean():.0%} of the tile", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("raw_dir", type=Path, help="from `dc_download.py`")
    parser.add_argument("lidar_dir", type=Path, help="from `copc_lidar.py`")
    args = parser.parse_args()
    csv.field_size_limit(1 << 30)
    started = time.monotonic()
    with tempfile.TemporaryDirectory(dir=args.lidar_dir) as laz_dir:
        rasters = read_survey(HEIGHTS, Path(laz_dir))
        add_dome(args.raw_dir / "buildings", Path(laz_dir))
    print(f"read in {time.monotonic() - started:.0f} s", flush=True)
    fill_trees(args.lidar_dir, rasters, fill_buildings(args.raw_dir / "buildings", rasters))
    print(f"done in {time.monotonic() - started:.0f} s")


if __name__ == "__main__":
    main()
