"""Turn a city's LiDAR into canopy rasters, tree masks, and the returns off its bridges.

Reads NOAA's copy of the city's point cloud (one of `SURVEYS`: cloud-optimized LAZ, EPSG:6347, meters above NAVD88),
thinned to a survey's `spacing_m`, one 2,500 ft tile (in the city's state plane) at a time, and writes for each:

- `<out_dir>/canopy/<x>_<y>.npz`, as `canopy_raster.py` does for New York,
- `<out_dir>/cover/<x>_<y>.npy`, as `canopy_cover.py` does, from the city's land cover, or from the returns where the survey labels trees,
- `<out_dir>/decks/<x>_<y>.npy`, every return within the bridges' outlines: x and y in feet, z in meters, and its class.

The files don't line up with the tiles, so it goes in steps:
what's needed of each file is downloaded once to `<out_dir>/laz`, and as each arrives, it's split into `<out_dir>/parts/<x>_<y>/<file>.npz`, with only the returns that matter
(from the ground, in the tree canopy, or on a bridge), and then each tile is built from its parts, which are deleted.
Files and tiles already done are skipped, so a stopped run resumes.
With `--decks-only`, it reads just the parts of files near bridges, and writes just `decks/`. See `PHILLY.md` and `DC.md`.
"""

import argparse
import csv
import functools
import http.client
import io
import itertools
import math
import re
import shutil
import struct
import threading
import time
import urllib.request
from collections.abc import Iterator
from concurrent.futures import Executor, Future, ProcessPoolExecutor, ThreadPoolExecutor, as_completed
from contextlib import contextmanager
from dataclasses import dataclass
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

from canopy_raster import CELL_FT, CELLS, GROUND, TILE_FT, UNCLASSIFIED, heights_above_ground, save
from cities import CITIES
from city_decks import read_outlines
from deck_build import BRIDGE_DECK

HOST = "noaa-nos-coastal-lidar-pds.s3.amazonaws.com"
LIDAR_EPSG = 6347


@dataclass(frozen=True)
class Survey:
    # Its directory on `HOST`, and the list of its files' bounds in there.
    path: str
    index: str
    # The spacing of the points read, in meters.
    spacing_m: float
    # Whether its trees are labeled. If not, they're the unlabeled returns within a land cover's canopy.
    labels_trees: bool


SURVEYS = {
    # 8 returns per m² of its 40.
    "philly": Survey("laz/geoid18/9848/", "minmax_pa2022_phil_m9848.csv", 1.5, False),
    # Flown in June 2020. The one of 2022 was in January, and finds only about half as much canopy, without leaves.
    "dc": Survey("laz/geoid18/9492/", "minmax_dc2020_dc_m9492.csv", 0.75, True),
}
# The most a point may be off for its conversion to feet to be a polynomial's, in feet.
MAX_OFF_FT = 0.01
# Ground returns kept as a thinned model of it.
KEY_POINT = 8
# Medium and high vegetation: over about 1 m.
TREES = (4, 5)
TREE_CANOPY = 1
OUTLINE_SLACK_FT = 3.0
# About how many points are unpacked at once.
BATCH = 500_000
# Files downloaded at once, which takes little memory or processor time.
DOWNLOADS = 32
# The layers at the start of each compressed part, of the 9 that it lists the sizes of: x and y, z, and the class.
LAYERS = struct.Struct("<10I")
LAYERS_READ = 3
FIELDS = DecompressionSelection.base().decompress_z().decompress_classification()
# About how much of a part those take. What's still missing after that is asked for again, which costs less than asking for too much.
FIRST_SHARE = 0.6
# Where trees' returns are in more than this share of the squares this wide, in meters, it's closed woods.
# They're shady however finely they're read, so the finest parts aren't there, which are a seventh of the download.
WOODS = 0.8
WOODS_CELL_M = 4.0
# How far past the city's limits is read, in meters, for the trees over its edge.
PAST_LIMITS_M = 60.0
COPY_BYTES = 1 << 20
RANGE_TRIES = 3
# Enough for a file's header.
HEAD_BYTES = 1 << 16

type Box = tuple[float, float, float, float]
type Tile = tuple[int, int]


def file_index(survey: Survey) -> list[tuple[str, Box]]:
    """Each file of the point cloud, by its path in the survey's, with its bounds."""
    with urllib.request.urlopen(f"https://{HOST}/{survey.path}{survey.index}", timeout=60) as response:
        rows = csv.reader(io.StringIO(response.read().decode()))
        return [parsed for row in rows if (parsed := parse_row(row)) is not None]


def parse_row(row: list[str]) -> tuple[str, Box] | None:
    """`name, min x, max x, min y, max y, ...`, or `None` for a heading. Some are written as `(np.float64(1.5)`."""
    try:
        west, east, south, north = (float(v.replace("np.float64", "").strip(" ()")) for v in row[1:5])
    except ValueError:
        return None
    return row[0].strip(), (west, south, east, north)


connections = threading.local()


def fetch(path: str, start: int, end: int | None, out: BinaryIO) -> int:
    """Copy a range of a file to the same place in `out`, and return the whole file's size.

    Each thread keeps its connection open, since there are tens of thousands of short ranges.
    The server closes one now and then, so a range that fails is asked for again on a new one.
    """
    for _ in range(RANGE_TRIES - 1):
        try:
            return fetch_once(path, start, end, out)
        except OSError:
            pass
    return fetch_once(path, start, end, out)


def fetch_once(path: str, start: int, end: int | None, out: BinaryIO) -> int:
    connection: http.client.HTTPSConnection | None = getattr(connections, "open", None)
    if connection is None:
        connection = connections.open = http.client.HTTPSConnection(HOST, timeout=60)
    try:
        connection.request("GET", f"/{path}", headers={"Range": f"bytes={start}-{'' if end is None else end - 1}"})
        response = connection.getresponse()
        if response.status != 206:
            raise OSError(f"{path}: status {response.status} for a range")
        _, last, size = map(int, re.findall(r"\d+", response.headers["Content-Range"]))
        out.seek(start)
        shutil.copyfileobj(response, out, COPY_BYTES)
        # A dropped connection can end a response early without an error.
        if out.tell() != last + 1:
            raise OSError(f"{path}: got {out.tell() - start} bytes of {last + 1 - start}")
    except (OSError, http.client.HTTPException) as error:
        connection.close()
        connections.open = None
        raise OSError(f"{path}: {error}") from error
    return size


def fetch_part(path: str, node: OctreeNode, record: int, out: BinaryIO) -> int:
    """Copy one compressed part, up to the end of the layers that are read, and return how many bytes that took.

    It's one whole record, the count of points, the size of each layer, and then the layers.
    What's unpacked doesn't look at the others, which are about 40% of the file.
    """
    end = node.offset + max(record + LAYERS.size, int(node.byte_size * FIRST_SHARE))
    end = min(end, node.offset + node.byte_size)
    fetch(path, node.offset, end, out)
    out.seek(node.offset + record)
    count, *sizes = LAYERS.unpack(out.read(LAYERS.size))
    if count != node.point_count or record + LAYERS.size + sum(sizes) != node.byte_size:
        raise ValueError(f"{path}: a part isn't laid out as expected")
    needed = node.offset + record + LAYERS.size + sum(sizes[:LAYERS_READ])
    if needed > end:
        fetch(path, end, needed, out)
    return max(needed, end) - node.offset


def finest_level(reader: CopcReader, spacing_m: float) -> int:
    """The level of a file's parts that has points at least this close, whether or not it has any so fine."""
    return math.ceil(math.log2(reader.copc_info.spacing / spacing_m))


def wanted_nodes(reader: CopcReader, spacing_m: float, within: shapely.Geometry) -> list[OctreeNode]:
    """The parts of a file down to a spacing that touch a shape in its meters, in the file's order."""
    levels = range(finest_level(reader, spacing_m) + 1)
    nodes: list[OctreeNode] = load_octree_for_query(reader.source, reader.copc_info, reader.root_page, level_range=levels)
    nodes = [n for n in nodes if n.byte_size > 0 and within.intersects(shapely.box(*n.bounds.mins[:2], *n.bounds.maxs[:2]))]
    return sorted(nodes, key=lambda node: node.offset)


def batches(nodes: list[OctreeNode]) -> Iterator[list[OctreeNode]]:
    """The parts, some at a time, since whole records of all of them take much more memory than what's kept."""
    before = itertools.accumulate((node.point_count for node in nodes), initial=0)
    for _, batch in itertools.groupby(zip(before, nodes, strict=False), key=lambda pair: pair[0] // BATCH):
        yield [node for _, node in batch]


def is_there(source: BinaryIO, node: OctreeNode, record: int) -> bool:
    """Whether a part was downloaded, rather than left as a hole, by the count of points at its start."""
    source.seek(node.offset + record)
    count: int = LAYERS.unpack(source.read(LAYERS.size))[0]
    return count > 0


def blank(out: BinaryIO, nodes: list[OctreeNode], record: int) -> None:
    """Make the parts that weren't asked for holes, since what's read for the header can have the start of one."""
    for node in nodes:
        if node.offset < HEAD_BYTES:
            out.seek(node.offset + record)
            out.write(bytes(LAYERS.size))


def outside_woods(nodes: list[OctreeNode], x: npt.NDArray[np.float64], y: npt.NDArray[np.float64]) -> list[OctreeNode]:
    """The parts that aren't all closed woods, given the trees' returns in the coarser ones."""
    result = []
    for node in nodes:
        west, south = node.bounds.mins[:2]
        side = node.bounds.maxs[0] - west
        inside = (x >= west) & (x < west + side) & (y >= south) & (y < south + side)
        across = math.ceil(side / WOODS_CELL_M)
        col = ((x[inside] - west) / WOODS_CELL_M).astype(np.int64)
        row = ((y[inside] - south) / WOODS_CELL_M).astype(np.int64)
        if len(np.unique(row * across + col)) <= WOODS * (side / WOODS_CELL_M) ** 2:
            result.append(node)
    return result


def local_name(name: str) -> str:
    """A file's name on disk, all in one directory."""
    return name.replace("/", "_")


def shape_path(copy: Path) -> Path:
    """Where the shape that a file was read within is kept, beside its copy."""
    return copy.with_name(f"{copy.name}.wkb")


def has_all(copy: Path, within: shapely.Geometry) -> bool:
    """Whether a file was downloaded for all of a shape, since an earlier run may have been for fewer tiles, with holes for the rest."""
    shape = shape_path(copy)
    # A little slack, since the same places can be put together in another order.
    return copy.exists() and shape.exists() and shapely.from_wkb(shape.read_bytes()).buffer(0.01).covers(within)


def tree_points(reader: CopcReader, nodes: list[OctreeNode]) -> tuple[npt.NDArray[np.float64], npt.NDArray[np.float64]]:
    """Where the returns labeled as trees are."""
    x, y = [np.zeros(0)], [np.zeros(0)]
    for batch in batches(nodes):
        points = reader._fetch_and_decompress_points_of_nodes(batch)
        tree = np.isin(np.asarray(points.classification), TREES)
        x.append(np.asarray(points.x)[tree])
        y.append(np.asarray(points.y)[tree])
    return np.concatenate(x), np.concatenate(y)


def download(survey: Survey, name: str, laz_dir: Path, within: shapely.Geometry, bridges: shapely.Geometry | None = None) -> int:
    """Copy what's read of a file into `laz_dir`, with holes for the rest, and return its size in megabytes.

    All of it is read around the bridges, even in woods.
    """
    done = laz_dir / local_name(name)
    if has_all(done, within):
        return 0
    partial = done.with_name(f"{done.name}.part")
    path = survey.path + name
    for attempt in range(5):
        try:
            with partial.open("w+b") as out:
                size = fetch(path, 0, HEAD_BYTES, out)
                out.seek(0)
                header = laspy.LasHeader.read_from(out)
                # The index of its parts is after the points.
                fetch(path, header.start_of_first_evlr, None, out)
                out.truncate(size)
                out.flush()
                record = header.point_format.size
                with partial.open("rb") as source:
                    reader = CopcReader(source, decompression_selection=FIELDS)
                    nodes = wanted_nodes(reader, survey.spacing_m, within)
                    finest = finest_level(reader, survey.spacing_m)
                    coarse = [node for node in nodes if node.key.level < finest]
                    fine = [node for node in nodes if node.key.level == finest]
                    total = sum(fetch_part(path, node, record, out) for node in coarse)
                    if survey.labels_trees and coarse:
                        out.flush()
                        on_bridge = [bridges is not None and bridges.intersects(shapely.box(*n.bounds.mins[:2], *n.bounds.maxs[:2])) for n in fine]
                        elsewhere = [node for node, on in zip(fine, on_bridge, strict=True) if not on]
                        fine = [node for node, on in zip(fine, on_bridge, strict=True) if on]
                        fine = sorted(fine + outside_woods(elsewhere, *tree_points(reader, coarse)), key=lambda node: node.offset)
                    total += sum(fetch_part(path, node, record, out) for node in fine)
                    asked = {node.offset for node in coarse + fine}
                    everywhere = shapely.box(*header.mins[:2], *header.maxs[:2])
                    blank(out, [node for node in wanted_nodes(reader, survey.spacing_m, everywhere) if node.offset not in asked], record)
            # Not while the new shape is beside an old copy.
            done.unlink(missing_ok=True)
            shape_path(done).write_bytes(shapely.to_wkb(within))
            partial.rename(done)
            return total // 1_000_000
        except OSError as error:
            print(f"{name}: retry {attempt + 1} after {error}", flush=True)
            time.sleep(5 * (attempt + 1))
    raise RuntimeError(f"failed to download {name}")


def read_points(path: Path, spacing_m: float, epsg: int) -> tuple[npt.NDArray[np.generic], ...]:
    """The returns downloaded of a file, as `locate` gives them, with only the position and class unpacked."""
    with path.open("rb") as source:
        reader = CopcReader(source, decompression_selection=FIELDS)
        everywhere = shapely.box(*reader.header.mins[:2], *reader.header.maxs[:2])
        record = reader.header.point_format.size
        nodes = [node for node in wanted_nodes(reader, spacing_m, everywhere) if is_there(source, node, record)]
        if not nodes:
            return tuple(np.zeros(0, kind) for kind in (np.uint8, np.int16, np.int16, np.float32, np.float32, np.float32))
        # What `reader.query` does, but for some of the parts at a time.
        located = [locate(reader._fetch_and_decompress_points_of_nodes(batch), epsg) for batch in batches(nodes)]
    return tuple(np.concatenate(column) for column in zip(*located, strict=True))


def cover_mask(path: Path, epsg: int, x: int, y: int) -> npt.NDArray[np.bool_]:
    """The tree canopy in one tile, from the land cover resampled to the tiles' own cells."""
    with rasterio.open(path) as source:
        if source.crs.to_epsg() != epsg or source.res != (CELL_FT, CELL_FT):
            raise ValueError(f"{path}: not {CELL_FT} ft cells in EPSG:{epsg}")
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
def lidar_to_feet(epsg: int) -> Transformer:
    """Made once in each process, since that takes longer than converting a batch of points."""
    return Transformer.from_crs(LIDAR_EPSG, epsg, always_xy=True)


def to_feet(x: npt.NDArray[np.float64], y: npt.NDArray[np.float64], epsg: int) -> tuple[npt.NDArray[np.float64], npt.NDArray[np.float64]]:
    """Points of the point cloud in the tiles' feet, by a quadratic fitted to the real conversion, which takes many times longer."""
    transformer = lidar_to_feet(epsg)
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


def locate(points: ScaleAwarePointRecord, epsg: int) -> tuple[npt.NDArray[np.generic], ...]:
    """Each return's class, its tile's x and y, its place in feet from the tile's southwest corner, and its elevation in meters."""
    kind = np.asarray(points.classification).astype(np.uint8)
    kind[kind == KEY_POINT] = GROUND
    wanted = np.isin(kind, (GROUND, UNCLASSIFIED, BRIDGE_DECK, *TREES))
    east, north = to_feet(np.asarray(points.x)[wanted], np.asarray(points.y)[wanted], epsg)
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


def split(
    path: Path,
    survey: Survey,
    epsg: int,
    cover: Path | None,
    tiles: dict[Tile, list[shapely.Geometry]],
    parts_dir: Path,
    decks_only: bool,
) -> int:
    """Read one file, and write each tile's share of the returns that matter, given the outlines in each.

    With `decks_only`, those are only the ones on bridges.
    """
    kind, tile_x, tile_y, local_x, local_y, z = read_points(path, survey.spacing_m, epsg)
    name = path.name
    kept = 0
    for (x, y), outlines in tiles.items():
        inside = np.flatnonzero((tile_x == x) & (tile_y == y))
        if len(inside) == 0:
            continue
        # Rounded to 32 bits, a point can land just past an edge.
        rows = np.clip(np.floor((TILE_FT - local_y[inside]) / CELL_FT), 0, CELLS - 1).astype(np.int32)
        cols = np.clip(np.floor(local_x[inside] / CELL_FT), 0, CELLS - 1).astype(np.int32)
        labeled = np.isin(kind[inside], TREES)
        # Trees over a bridge would hide the height of its deck.
        on_deck = deck_mask(outlines, x, y)[rows, cols] & ~labeled
        if decks_only:
            keep = on_deck
        else:
            tree = labeled if cover is None else cover_mask(cover, epsg, x, y)[rows, cols]
            keep = (kind[inside] == GROUND) | on_deck | tree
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
    shape_path(path).unlink(missing_ok=True)
    return kept


def done_path(parts_dir: Path, name: str) -> Path:
    return parts_dir / f"{local_name(name)}.done"


def is_split(parts_dir: Path, name: str, tiles: dict[Tile, list[shapely.Geometry]]) -> bool:
    """Whether a file has been split for all of these tiles, since an earlier run may have been for fewer."""
    path = done_path(parts_dir, name)
    return path.exists() and {f"{x}_{y}" for x, y in tiles} <= set(path.read_text().split())


def build(cover: Path | None, epsg: int, x: int, y: int, out_dir: Path, decks_only: bool) -> int:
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
        if cover is None:
            # Only the trees, as the unlabeled returns that the heights are taken from.
            labeled = np.isin(kind, TREES)
            keep = labeled | (kind == GROUND)
            kind[labeled] = UNCLASSIFIED
            top, hist = heights_above_ground(local_x[keep], local_y[keep], z[keep], kind[keep])
            mask = top > 0
        else:
            top, hist = heights_above_ground(local_x, local_y, z, kind)
            mask = cover_mask(cover, epsg, x, y)
        np.save(out_dir / "cover" / f"{name}.npy", np.packbits(mask, axis=1))
        # Last, since it's what a rerun looks for.
        save(out_dir / "canopy" / f"{name}.npz", top, hist)
    for part in loaded:
        part.close()
    shutil.rmtree(folder, ignore_errors=True)
    return len(z)


@contextmanager
def cancelling(*pools: Executor) -> Iterator[None]:
    """Drop the jobs that haven't started if one fails, so that a failure doesn't wait for them."""
    try:
        yield
    except BaseException:
        for pool in pools:
            pool.shutdown(wait=False, cancel_futures=True)
        raise


def report(what: str, futures: dict[Future[int], str], unit: str) -> None:
    """Print each job's result as it's done, and stop at the first that failed."""
    started = time.monotonic()
    for done, job in enumerate(as_completed(futures), 1):
        print(f"{what} {done}/{len(futures)} {futures[job]}: {job.result()} {unit}, {time.monotonic() - started:.0f} s", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("raw_dir", type=Path, help="from the city's download script")
    parser.add_argument("out_dir", type=Path)
    parser.add_argument("--city", choices=sorted(SURVEYS), required=True)
    parser.add_argument("--cover", type=Path, help="the land cover, resampled as `PHILLY.md` says, for a survey that doesn't label trees")
    parser.add_argument("--workers", type=int, default=3, help="each takes up to about 750 MB of memory")
    parser.add_argument("--only", help="tiles to build, as `x_y` separated by commas (default all); with `--decks-only`, use another `out_dir` for each set")
    parser.add_argument("--download-only", action="store_true", help="stop once the files are on disk, before any heavy work")
    parser.add_argument("--decks-only", action="store_true", help="only the returns on bridges, in an `out_dir` of their own")
    args = parser.parse_args()
    survey, epsg = SURVEYS[args.city], CITIES[args.city].epsg
    if (args.cover is None) != (survey.labels_trees or args.decks_only):
        parser.error("`--cover` is for a survey that doesn't label trees, and it needs one")
    for name in ("canopy", "cover", "decks", "parts", "laz"):
        (args.out_dir / name).mkdir(parents=True, exist_ok=True)

    from_lonlat = Transformer.from_crs(4326, epsg, always_xy=True)
    to_lidar = Transformer.from_crs(epsg, LIDAR_EPSG, always_xy=True)

    def project(coords: npt.NDArray[np.float64]) -> npt.NDArray[np.float64]:
        return np.column_stack(from_lonlat.transform(coords[:, 0], coords[:, 1]))

    limits = shapely.transform(shapely.from_geojson((args.raw_dir / "limits.geojson").read_text()), project)
    shapely.prepare(limits)
    outlines = [
        shapely.transform(outline.shape, project).buffer(OUTLINE_SLACK_FT)
        for outline in read_outlines(args.raw_dir, args.city, meters=False)
    ]
    outline_tree = shapely.STRtree(outlines)
    index = file_index(survey)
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

    def project_to_lidar(coords: npt.NDArray[np.float64]) -> npt.NDArray[np.float64]:
        return np.column_stack(to_lidar.transform(coords[:, 0], coords[:, 1]))

    # What to read of each file: around its bridges, or its share of the tiles that's in the city.
    edge = shapely.transform(limits, project_to_lidar).buffer(PAST_LIMITS_M)
    within: dict[str, shapely.Geometry] = {}
    bridges: dict[str, shapely.Geometry] = {}
    for name, near in left.items():
        bridges[name] = shapely.transform(shapely.union_all([shape for shapes in near.values() for shape in shapes]), project_to_lidar)
        if args.decks_only:
            within[name] = bridges[name]
        else:
            squares = [shapely.box(x * TILE_FT, y * TILE_FT, (x + 1) * TILE_FT, (y + 1) * TILE_FT) for x, y in near]
            within[name] = shapely.transform(shapely.union_all(squares), project_to_lidar).intersection(edge)
        shapely.prepare(within[name])
    with ThreadPoolExecutor(DOWNLOADS) as downloads, ProcessPoolExecutor(args.workers) as pool:
        copies = {downloads.submit(download, survey, name, laz_dir, within[name], bridges[name]): name for name in left}
        if args.download_only:
            with cancelling(downloads):
                report("download", copies, "MB")
            return
        # Each is split once it's here, so that the processors work while the rest downloads.
        splits: dict[Future[int], str] = {}
        started = time.monotonic()
        megabytes = 0
        with cancelling(downloads, pool):
            for copy in as_completed(copies):
                name = copies[copy]
                megabytes += copy.result()
                job = pool.submit(split, laz_dir / local_name(name), survey, epsg, args.cover, left[name], parts_dir, args.decks_only)
                splits[job] = name
            print(f"{len(copies)} files downloaded, {megabytes} MB, {time.monotonic() - started:.0f} s", flush=True)
            report("file", splits, "returns")
            builds = {pool.submit(build, args.cover, epsg, x, y, args.out_dir, args.decks_only): f"{x}_{y}" for x, y in tiles}
            report("tile", builds, "returns")
    shutil.rmtree(parts_dir)


if __name__ == "__main__":
    main()
