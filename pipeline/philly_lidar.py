"""Turn Philadelphia's 2022 LiDAR into canopy rasters, tree masks, and the returns off its bridges.

Reads NOAA's copy of the city's point cloud (dataset 9848, cloud-optimized LAZ, EPSG:6347, meters above NAVD88),
thinned to about 8 returns per m² of its 40, one 2,500 ft tile (EPSG:2272) at a time, and writes for each:

- `<out_dir>/canopy/<x>_<y>.npz`, as `canopy_raster.py` does for New York,
- `<out_dir>/cover/<x>_<y>.npy`, as `canopy_cover.py` does, from the city's 2018 land cover,
- `<out_dir>/decks/<x>_<y>.npy`, every return within the outlines of `philly_decks.py`: x and y in feet, z in meters, and its class.

The files don't line up with the tiles, so it goes in steps:
what's needed of each file is downloaded once to `<out_dir>/laz`, and split into `<out_dir>/parts/<x>_<y>/<file>.npz`, with only the returns that matter
(from the ground, in the tree canopy, or on a bridge), and then each tile is built from its parts, which are deleted.
Files and tiles already done are skipped, so a stopped run resumes.
With `--decks-only`, it reads just the parts of files near bridges, and writes just `decks/`. See `PHILLY.md`.
"""

import argparse
import csv
import functools
import io
import itertools
import math
import re
import shutil
import time
import urllib.request
from collections.abc import Callable
from concurrent.futures import Executor, ProcessPoolExecutor, ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import BinaryIO

import laspy
import numpy as np
import numpy.typing as npt
import rasterio
import rasterio.features
import shapely
from laspy import CopcReader, DecompressionSelection, ScaleAwarePointRecord
from laspy.copc import OctreeNode, load_octree_for_query
from pyproj import Transformer
from rasterio.windows import Window

import philly_decks
from canopy_raster import CELL_FT, CELLS, GROUND, TILE_FT, UNCLASSIFIED, heights_above_ground, save
from philly_decks import BRIDGE_DECK

BASE_URL = "https://noaa-nos-coastal-lidar-pds.s3.amazonaws.com/laz/geoid18/9848/"
INDEX = "minmax_pa2022_phil_m9848.csv"
LIDAR_EPSG = 6347
EPSG = 2272
# The spacing of the points read, in meters.
SPACING_M = 1.5
# The most a point may be off for its conversion to feet to be a polynomial's, in feet.
MAX_OFF_FT = 0.01
# Ground returns kept as a thinned model of it.
KEY_POINT = 8
TREE_CANOPY = 1
OUTLINE_SLACK_FT = 3.0
# About how many points are unpacked at once.
BATCH = 500_000
# Files downloaded at once, which takes little memory or processor time.
DOWNLOADS = 8
COPY_BYTES = 1 << 20
# Enough for a file's header.
HEAD_BYTES = 1 << 16

type Box = tuple[float, float, float, float]
type Tile = tuple[int, int]


def file_index() -> list[tuple[str, Box]]:
    """Each file of the point cloud, with its bounds."""
    with urllib.request.urlopen(BASE_URL + INDEX, timeout=60) as response:
        rows = csv.reader(io.StringIO(response.read().decode()))
        return [parsed for row in rows if (parsed := parse_row(row)) is not None]


def parse_row(row: list[str]) -> tuple[str, Box] | None:
    """`name, min x, max x, min y, max y, ...`, or `None` for a heading. Some are written as `(np.float64(1.5)`."""
    try:
        west, east, south, north = (float(v.replace("np.float64", "").strip(" ()")) for v in row[1:5])
    except ValueError:
        return None
    return row[0].strip().rsplit("/", 1)[-1], (west, south, east, north)


def fetch(name: str, start: int, end: int | None, out: BinaryIO) -> int:
    """Copy a range of a file to the same place in `out`, and return the whole file's size."""
    request = urllib.request.Request(BASE_URL + name, headers={"Range": f"bytes={start}-{'' if end is None else end - 1}"})
    with urllib.request.urlopen(request, timeout=60) as response:
        if response.status != 206:
            raise OSError(f"{name}: status {response.status} for a range")
        _, last, size = map(int, re.findall(r"\d+", response.headers["Content-Range"]))
        out.seek(start)
        shutil.copyfileobj(response, out, COPY_BYTES)
        # A dropped connection can end a response early without an error.
        if out.tell() != last + 1:
            raise OSError(f"{name}: got {out.tell() - start} bytes of {last + 1 - start}")
    return size


def wanted_nodes(reader: CopcReader, near: shapely.Geometry | None) -> list[OctreeNode]:
    """The parts of a file down to `SPACING_M`, in its order, or only those that touch a shape in its meters."""
    levels = range(math.ceil(math.log2(reader.copc_info.spacing / SPACING_M)) + 1)
    nodes: list[OctreeNode] = load_octree_for_query(reader.source, reader.copc_info, reader.root_page, level_range=levels)
    if near is not None:
        nodes = [node for node in nodes if near.intersects(shapely.box(*node.bounds.mins[:2], *node.bounds.maxs[:2]))]
    return sorted(nodes, key=lambda node: node.offset)


def download(name: str, laz_dir: Path, near: shapely.Geometry | None) -> int:
    """Copy what's read of a file into `<laz_dir>/<name>`, with holes for the rest, and return its size in megabytes."""
    partial = laz_dir / f"{name}.part"
    for attempt in range(5):
        try:
            with partial.open("w+b") as out:
                size = fetch(name, 0, HEAD_BYTES, out)
                out.seek(0)
                # The index of its parts is after the points.
                index_at = laspy.LasHeader.read_from(out).start_of_first_evlr
                fetch(name, index_at, None, out)
                out.truncate(size)
                out.flush()
                total = 0
                with partial.open("rb") as source:
                    nodes = wanted_nodes(CopcReader(source), near)
                for start, end in joined([(node.offset, node.offset + node.byte_size) for node in nodes if node.byte_size > 0]):
                    fetch(name, start, end, out)
                    total += end - start
            partial.rename(laz_dir / name)
            return total // 1_000_000
        except OSError as error:
            print(f"{name}: retry {attempt + 1} after {error}", flush=True)
            time.sleep(5 * (attempt + 1))
    raise RuntimeError(f"failed to download {name}")


def joined(ranges: list[tuple[int, int]]) -> list[tuple[int, int]]:
    """Sorted ranges, with those that touch made one."""
    result: list[tuple[int, int]] = []
    for start, end in ranges:
        if result and result[-1][1] == start:
            result[-1] = (result[-1][0], end)
        else:
            result.append((start, end))
    return result


def read_points(path: Path, near: shapely.Geometry | None) -> tuple[npt.NDArray[np.generic], ...]:
    """A downloaded file's thinned returns, as `locate` gives them, with only the position and class unpacked."""
    fields = DecompressionSelection.base().decompress_z().decompress_classification()
    with path.open("rb") as source:
        reader = CopcReader(source, decompression_selection=fields)
        nodes = wanted_nodes(reader, near)
        if not nodes:
            return tuple(np.zeros(0, kind) for kind in (np.uint8, np.int16, np.int16, np.float32, np.float32, np.float32))
        before = np.cumsum([0, *(node.point_count for node in nodes)])[:-1]
        # What `reader.query` does, but for some of the nodes at a time, since whole records take much more memory.
        batches = [
            locate(reader._fetch_and_decompress_points_of_nodes([node for _, node in batch]))
            for _, batch in itertools.groupby(zip(before // BATCH, nodes, strict=True), key=lambda pair: pair[0])
        ]
    return tuple(np.concatenate(column) for column in zip(*batches, strict=True))


def cover_mask(path: Path, x: int, y: int) -> npt.NDArray[np.bool_]:
    """The tree canopy in one tile, from the land cover resampled to the tiles' own cells."""
    with rasterio.open(path) as source:
        if source.crs.to_epsg() != EPSG or source.res != (CELL_FT, CELL_FT):
            raise ValueError(f"{path}: not {CELL_FT} ft cells in EPSG:{EPSG}")
        col = round((x * TILE_FT - source.bounds.left) / CELL_FT)
        row = round((source.bounds.top - (y + 1) * TILE_FT) / CELL_FT)
        band = source.read(1, window=Window(col, row, CELLS, CELLS), boundless=True, fill_value=0)
    mask: npt.NDArray[np.bool_] = band == TREE_CANOPY
    return mask


def deck_mask(outlines: list[shapely.Geometry], x: int, y: int) -> npt.NDArray[np.bool_]:
    """Which of a tile's cells a bridge's outline touches."""
    if not outlines:
        return np.zeros((CELLS, CELLS), bool)
    transform = rasterio.Affine(CELL_FT, 0, x * TILE_FT, 0, -CELL_FT, (y + 1) * TILE_FT)
    mask = rasterio.features.rasterize(outlines, (CELLS, CELLS), transform=transform, all_touched=True)
    return mask.astype(bool)


@functools.cache
def lidar_to_feet() -> Transformer:
    """Made once in each process, since that takes longer than converting a batch of points."""
    return Transformer.from_crs(LIDAR_EPSG, EPSG, always_xy=True)


def to_feet(x: npt.NDArray[np.float64], y: npt.NDArray[np.float64]) -> tuple[npt.NDArray[np.float64], npt.NDArray[np.float64]]:
    """Points of the point cloud in the tiles' feet, by a quadratic fitted to the real conversion, which takes many times longer."""
    transformer = lidar_to_feet()
    if len(x) == 0:
        return x, y
    middle_x, middle_y = (x.min() + x.max()) / 2, (y.min() + y.max()) / 2
    half = max(np.ptp(x), np.ptp(y), 1.0) / 2

    def terms(u: npt.NDArray[np.float64], v: npt.NDArray[np.float64]) -> list[npt.NDArray[np.float64]]:
        return [np.ones_like(u), u, v, u * u, u * v, v * v]

    u, v = (axis.reshape(-1) for axis in np.meshgrid(np.linspace(-1, 1, 9), np.linspace(-1, 1, 9)))
    grid = np.column_stack(terms(u, v))
    exact = np.column_stack(transformer.transform(middle_x + u * half, middle_y + v * half))
    fit = np.linalg.lstsq(grid, exact, rcond=None)[0]
    if np.abs(grid @ fit - exact).max() > MAX_OFF_FT:
        return transformer.transform(x, y)
    u, v = (x - middle_x) / half, (y - middle_y) / half
    # Horner's way, to go over the points as few times as possible.
    east, north = (c[0] + u * (c[1] + u * c[3] + v * c[4]) + v * (c[2] + v * c[5]) for c in fit.T)
    return east, north


def locate(points: ScaleAwarePointRecord) -> tuple[npt.NDArray[np.generic], ...]:
    """Each return's class, its tile's x and y, its place in feet from the tile's southwest corner, and its elevation in meters."""
    kind = np.asarray(points.classification).astype(np.uint8)
    kind[kind == KEY_POINT] = GROUND
    wanted = (kind == GROUND) | (kind == UNCLASSIFIED) | (kind == BRIDGE_DECK)
    east, north = to_feet(np.asarray(points.x)[wanted], np.asarray(points.y)[wanted])
    # Rows count from a tile's north edge, which so belongs to it.
    tile_x, tile_y = np.floor(east / TILE_FT), np.ceil(north / TILE_FT) - 1
    return (
        kind[wanted],
        tile_x.astype(np.int16),
        tile_y.astype(np.int16),
        (east - tile_x * TILE_FT).astype(np.float32),
        (north - tile_y * TILE_FT).astype(np.float32),
        np.asarray(points.z)[wanted].astype(np.float32),
    )


def split(path: Path, cover: Path, tiles: dict[Tile, list[shapely.Geometry]], parts_dir: Path, near: shapely.Geometry | None) -> int:
    """Read one file, and write each tile's share of the returns that matter, given the outlines in each.

    Those are only the ones on bridges, given the shape to read `near`.
    """
    kind, tile_x, tile_y, local_x, local_y, z = read_points(path, near)
    name = path.name
    kept = 0
    for (x, y), outlines in tiles.items():
        inside = np.flatnonzero((tile_x == x) & (tile_y == y))
        if len(inside) == 0:
            continue
        # Rounded to 32 bits, a point can land just past an edge.
        rows = np.clip(np.floor((TILE_FT - local_y[inside]) / CELL_FT), 0, CELLS - 1).astype(np.int32)
        cols = np.clip(np.floor(local_x[inside] / CELL_FT), 0, CELLS - 1).astype(np.int32)
        on_deck = deck_mask(outlines, x, y)[rows, cols]
        keep = on_deck if near is not None else (kind[inside] == GROUND) | on_deck | cover_mask(cover, x, y)[rows, cols]
        folder = parts_dir / f"{x}_{y}"
        folder.mkdir(exist_ok=True)
        with (folder / f"{name}.npz").open("wb") as f:
            np.savez(
                f,
                x=local_x[inside][keep],
                y=local_y[inside][keep],
                z=z[inside][keep],
                kind=kind[inside][keep],
                deck=on_deck[keep],
            )
        kept += int(keep.sum())
    done_path(parts_dir, name).write_text("\n".join(f"{x}_{y}" for x, y in tiles))
    path.unlink()
    return kept


def done_path(parts_dir: Path, name: str) -> Path:
    return parts_dir / f"{name}.done"


def is_split(parts_dir: Path, name: str, tiles: dict[Tile, list[shapely.Geometry]]) -> bool:
    """Whether a file has been split for all of these tiles, since an earlier run may have been for fewer."""
    path = done_path(parts_dir, name)
    return path.exists() and {f"{x}_{y}" for x, y in tiles} <= set(path.read_text().split())


def build(cover: Path, x: int, y: int, out_dir: Path, decks_only: bool) -> int:
    """Write one tile's rasters, or only its returns on bridges, from its parts, and delete them."""
    name = f"{x}_{y}"
    folder = out_dir / "parts" / name
    loaded = [np.load(path) for path in sorted(folder.glob("*.npz"))]

    def field(key: str) -> npt.NDArray[np.generic]:
        return np.concatenate([part[key] for part in loaded]) if loaded else np.zeros(0)

    local_x, local_y, z = (field(key).astype(np.float64) for key in ("x", "y", "z"))
    kind = field("kind").astype(np.uint8)
    deck = field("deck").astype(bool)
    rows = np.column_stack([local_x[deck] + x * TILE_FT, local_y[deck] + y * TILE_FT, z[deck], kind[deck]])
    partial = out_dir / "decks" / f"{name}.part"
    with partial.open("wb") as f:
        np.save(f, rows)
    partial.rename(partial.with_suffix(".npy"))
    if not decks_only:
        top, hist = heights_above_ground(local_x, local_y, z, kind)
        np.save(out_dir / "cover" / f"{name}.npy", np.packbits(cover_mask(cover, x, y), axis=1))
        # Last, since it's what a rerun looks for.
        save(out_dir / "canopy" / f"{name}.npz", top, hist)
    for part in loaded:
        part.close()
    shutil.rmtree(folder, ignore_errors=True)
    return len(z)


def run[**P](pool: Executor, what: str, work: Callable[P, int], jobs: dict[str, tuple[object, ...]], unit: str = "returns") -> None:
    started = time.monotonic()
    with pool:
        futures = {pool.submit(work, *args): name for name, args in jobs.items()}
        for done, job in enumerate(as_completed(futures), 1):
            print(f"{what} {done}/{len(futures)} {futures[job]}: {job.result()} {unit}, {time.monotonic() - started:.0f} s", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("raw_dir", type=Path, help="from `philly_download.py`")
    parser.add_argument("cover", type=Path, help="the land cover, resampled as `PHILLY.md` says")
    parser.add_argument("out_dir", type=Path)
    parser.add_argument("--workers", type=int, default=3, help="each takes up to about 750 MB of memory")
    parser.add_argument("--only", help="tiles to build, as `x_y` separated by commas (default all); with `--decks-only`, use another `out_dir` for each set")
    parser.add_argument("--download-only", action="store_true", help="stop once the files are on disk, before any heavy work")
    parser.add_argument("--decks-only", action="store_true", help="only the returns on bridges, in an `out_dir` of their own")
    args = parser.parse_args()
    for name in ("canopy", "cover", "decks", "parts", "laz"):
        (args.out_dir / name).mkdir(parents=True, exist_ok=True)

    from_lonlat = Transformer.from_crs(4326, EPSG, always_xy=True)
    to_lidar = Transformer.from_crs(EPSG, LIDAR_EPSG, always_xy=True)

    def project(coords: npt.NDArray[np.float64]) -> npt.NDArray[np.float64]:
        return np.column_stack(from_lonlat.transform(coords[:, 0], coords[:, 1]))

    limits = shapely.transform(shapely.from_geojson((args.raw_dir / "limits.geojson").read_text()), project)
    shapely.prepare(limits)
    outlines = [
        shapely.transform(outline.shape, project).buffer(OUTLINE_SLACK_FT)
        for outline in philly_decks.read_outlines(args.raw_dir, meters=False)
    ]
    outline_tree = shapely.STRtree(outlines)
    index = file_index()
    file_tree = shapely.STRtree([shapely.box(*box) for _, box in index])
    west, south, east, north = (int(v // TILE_FT) for v in shapely.bounds(limits))
    only = None if args.only is None else set(args.only.split(","))
    tiles: dict[Tile, list[shapely.Geometry]] = {}
    by_file: dict[str, dict[Tile, list[shapely.Geometry]]] = {}
    for x in range(west, east + 1):
        for y in range(south, north + 1):
            name = f"{x}_{y}"
            square = shapely.box(x * TILE_FT, y * TILE_FT, (x + 1) * TILE_FT, (y + 1) * TILE_FT)
            if (only is not None and name not in only) or not limits.intersects(square):
                continue
            if (args.out_dir / ("decks" if args.decks_only else "canopy") / f"{name}.{'npy' if args.decks_only else 'npz'}").exists():
                continue
            here = [outlines[i] for i in outline_tree.query(square, predicate="intersects").tolist()]
            if args.decks_only and not here:
                continue
            tiles[(x, y)] = here
            for i in file_tree.query(shapely.box(*to_lidar.transform_bounds(*square.bounds))).tolist():
                by_file.setdefault(index[i][0], {})[(x, y)] = tiles[(x, y)]
    parts_dir = args.out_dir / "parts"
    left = {name: near for name, near in by_file.items() if not is_split(parts_dir, name, near)}
    laz_dir = args.out_dir / "laz"
    near_of: dict[str, shapely.Geometry | None] = dict.fromkeys(left)
    if args.decks_only:

        def project_to_lidar(coords: npt.NDArray[np.float64]) -> npt.NDArray[np.float64]:
            return np.column_stack(to_lidar.transform(coords[:, 0], coords[:, 1]))

        for name, near in left.items():
            near_of[name] = shapely.transform(shapely.union_all([shape for shapes in near.values() for shape in shapes]), project_to_lidar)
    run(ThreadPoolExecutor(DOWNLOADS), "download", download, {n: (n, laz_dir, near_of[n]) for n in left if not (laz_dir / n).exists()}, "MB")
    if args.download_only:
        return
    splits = {n: (laz_dir / n, args.cover, near, parts_dir, near_of[n]) for n, near in left.items()}
    run(ProcessPoolExecutor(args.workers), "file", split, splits)
    builds = {f"{x}_{y}": (args.cover, x, y, args.out_dir, args.decks_only) for x, y in tiles}
    run(ProcessPoolExecutor(args.workers), "tile", build, builds)
    shutil.rmtree(parts_dir)


if __name__ == "__main__":
    main()
