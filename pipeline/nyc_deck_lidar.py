"""Read the returns of New York's 2017 LiDAR that are on footbridges, for `deck_build.py`: those the city hasn't surveyed heights for.

The point cloud is a 109 GB zip of LAZ files (NYC Open Data `7sc8-jtbz`), one for each 2,500 ft tile, of about 60 MB.
A LAZ file is made of chunks of 50,000 returns, in the order they were flown, so each is a strip across a flight's path, a few meters long.
The first return of a chunk isn't compressed, so those are read alone, and their times and places give each plane's path.
Several flights pass each footbridge, and agree on its height, so only the one that saw it best is read, and another if that one labeled too little of it.
Of each, only the chunks from when it passed are, and the last of those only as far as is needed.
Writes `<out_dir>/<x>_<y>.npy` for each tile, as `philly_lidar.py` does:
x and y in feet (EPSG:2263), z in meters, and the class of every return within the outlines.
It's in Python like the rest of the pipeline, for `shapely` and `laspy`, with the unpacking in Rust (`lazrs`):
nearly all of the time is the download, so another language would save little.
Tiles already done are skipped, so a stopped run resumes. See `DECKS.md`.
"""

import argparse
import http.client
import io
import json
import math
import re
import threading
import time
import zipfile
import zlib
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import IO, NamedTuple, cast
from urllib.parse import urlsplit

import laspy
import lazrs
import numpy as np
import numpy.typing as npt
import shapely
from pyproj import Transformer

from canopy_raster import FT, TILE_FT
from deck_build import BRIDGE_DECK, FloatArray, read_surveyed, to_lonlat

URL = (
    "https://data.cityofnewyork.us/api/views/7sc8-jtbz/files/dfe8b336-0307-4235-b00e-2742d8ac552a"
    "?filename=TopoBathymetric_Classified_LAZ.zip"
)
EPSG = 2263
# The survey's outlines and the LiDAR can be this far apart.
SLACK_FT = 3.0
ATTEMPTS = 6
# Enough for a file's header in the zip, or for the bounds in a LAZ file's own.
HEAD_BYTES = 1024
# Enough for a LAZ file's header and what describes its chunks, and for the table of their lengths at its end.
LAZ_HEAD_BYTES = 1 << 12
LAZ_TAIL_BYTES = 1 << 12
# The first return is read of one in this many chunks, and then of all of them near a bridge.
PROBE_EVERY = 4
# A flight with fewer chunks probed than this has no path, and one with fewer than the second has only a straight one.
MIN_PROBES = 5
MIN_BENT = 9
# How far inside the edge of what a flight saw a bridge must be to be read from it alone.
INSIDE_FT = 40.0
# How much further than the first returns the rest can be from the path fitted to them, and at least how many seconds.
SPARE = 1.2
SPARE_S = 0.03
# Bridges are cut into pieces of this size, each read from the flights that saw it best.
PIECE_FT = 300.0
# A path off by more seconds than this is of the laser that maps the water, which sweeps in circles, and which has few returns on bridges.
STEADY_S = 1.0
# A flight that has fewer returns labeled as a bridge's than this, for each square foot of one, isn't enough alone.
LABELED = 0.2
# The plane pitches slowly, so its path's times are put right by the first returns from this many seconds around, and are then this close.
AROUND_S = 0.6
CLOSE_S = 0.04
# How much more of a chunk to read than the share of its time that's needed, since returns aren't as many or as large throughout.
MORE = 0.1
# How much further into a chunk's bytes than into its returns to read.
AHEAD = 0.05
# Tiles at once, each in its own process since so many small requests keep Python busy, and each one's requests at once.
# The server stalls at about 120 in all.
TILES = 12
REQUESTS = 8

type Tile = tuple[int, int]
# Where a tile's LAZ file is in the zip: its first byte, one past its last, and whether it's compressed again, as a few small ones are.
type Place = tuple[int, int, bool]


class RangeFile(io.RawIOBase):
    """The zip, read by ranges."""

    def __init__(self) -> None:
        self.at = 0
        self.size = fetch(0, 1)[1]

    def seekable(self) -> bool:
        return True

    def readable(self) -> bool:
        return True

    def tell(self) -> int:
        return self.at

    def seek(self, offset: int, whence: int = io.SEEK_SET) -> int:
        self.at = offset + {io.SEEK_SET: 0, io.SEEK_CUR: self.at, io.SEEK_END: self.size}[whence]
        return self.at

    def read(self, size: int = -1) -> bytes:
        end = self.size if size < 0 else min(self.size, self.at + size)
        if end <= self.at:
            return b""
        data = fetch(self.at, end)[0]
        self.at = end
        return data


HOST = threading.local()


def fetch(start: int, end: int) -> tuple[bytes, int]:
    """A range of the zip, and the size of the whole. Each thread keeps its connection."""
    parts = urlsplit(URL)
    for attempt in range(ATTEMPTS):
        try:
            if getattr(HOST, "connection", None) is None:
                HOST.connection = http.client.HTTPSConnection(parts.netloc, timeout=30)
            connection: http.client.HTTPSConnection = HOST.connection
            connection.request("GET", f"{parts.path}?{parts.query}", headers={"Range": f"bytes={start}-{end - 1}"})
            response = connection.getresponse()
            # Before reading any, since without the range it's the whole zip.
            if response.status != 206:
                raise OSError(f"status {response.status} for a range")
            data = response.read()
            if len(data) != end - start:
                raise OSError(f"{len(data)} bytes of {end - start}")
            return data, int(response.headers["Content-Range"].rsplit("/", 1)[1])
        except (OSError, http.client.HTTPException) as error:
            HOST.connection.close()
            HOST.connection = None
            if attempt > 0:
                print(f"retry {attempt + 1} after {error!r}", flush=True)
                time.sleep(2 * attempt)
    raise RuntimeError(f"failed to fetch bytes {start} to {end}")


def read(where: Place) -> bytes:
    """A LAZ file, or the start of one."""
    start, end, deflated = where
    data, _ = fetch(start, end)
    return zlib.decompressobj(-zlib.MAX_WBITS).decompress(data) if deflated else data


def place(info: zipfile.ZipInfo) -> tuple[Tile, Place]:
    """A LAZ file's tile, from the bounds in its header, and where it is."""
    head, _ = fetch(info.header_offset, info.header_offset + HEAD_BYTES)
    # The sizes of its name and extra field, which can differ from those in the zip's list.
    start = 30 + int.from_bytes(head[26:28], "little") + int.from_bytes(head[28:30], "little")
    first = info.header_offset + start
    deflated = info.compress_type == zipfile.ZIP_DEFLATED
    las = read((first, first + min(HEAD_BYTES, info.compress_size), deflated))
    if head[:4] != b"PK\x03\x04" or las[:4] != b"LASF":
        raise ValueError(f"{info.filename} isn't a LAZ file")
    max_x, min_x, max_y, min_y = np.frombuffer(las[179:211], "<f8").tolist()
    tile = (int((min_x + max_x) / 2 // TILE_FT), int((min_y + max_y) / 2 // TILE_FT))
    return tile, (first, first + info.compress_size, deflated)


def places(cache: Path) -> dict[Tile, Place]:
    """Where each tile's LAZ file is in the zip."""
    if not cache.exists():
        with zipfile.ZipFile(cast(IO[bytes], RangeFile())) as archive:
            infos = [info for info in archive.infolist() if info.filename.endswith(".laz")]
        with ThreadPoolExecutor(8) as pool:
            found = list(pool.map(place, infos))
        if len(dict(found)) != len(found):
            raise ValueError("two files cover the same tile")
        cache.write_text(json.dumps([[*tile, *where] for tile, where in found]))
    return {(x, y): (start, end, deflated) for x, y, start, end, deflated in json.loads(cache.read_text())}


def by_tile(shapes: list[shapely.Geometry]) -> dict[Tile, list[shapely.Geometry]]:
    """The shapes, in feet, that reach each tile."""
    found: dict[Tile, list[shapely.Geometry]] = {}
    for shape in shapes:
        west, south, east, north = (int(edge // TILE_FT) for edge in shape.bounds)
        for x in range(west, east + 1):
            for y in range(south, north + 1):
                if shape.intersects(shapely.box(x * TILE_FT, y * TILE_FT, (x + 1) * TILE_FT, (y + 1) * TILE_FT)):
                    found.setdefault((x, y), []).append(shape)
    return found


class FlightPath(NamedTuple):
    """When a plane saw each place: `terms` of the time from `begin`, for 1, x, y, and the square of the distance across its path."""

    begin: float
    middle: FloatArray
    across: FloatArray
    terms: FloatArray
    # The most the time is off by.
    off: float
    # The edges of what it saw, across its path, and the times it was there.
    low: float
    high: float
    first: float
    last: float

    def sides(self, points: FloatArray) -> FloatArray:
        result: FloatArray = (points - self.middle) @ self.across
        return result

    def times(self, points: FloatArray) -> FloatArray:
        from_middle = points - self.middle
        result: FloatArray = self.begin + np.column_stack([np.ones(len(points)), from_middle, self.sides(points) ** 2]) @ self.terms
        return result


def fit(points: FloatArray, seconds: FloatArray) -> FlightPath | None:
    """A flight's path from some of its returns, or `None` if there are too few. It flies straight and steadily across a tile."""
    if len(points) < MIN_PROBES:
        return None
    middle = points.mean(axis=0)
    begin = float(seconds.mean())
    flat = np.column_stack([np.ones(len(points)), points - middle])
    terms, _, rank, _ = np.linalg.lstsq(flat, seconds - begin)
    pace = float(np.hypot(terms[1], terms[2]))
    if rank < 3 or pace == 0:
        return None
    across = np.array([-terms[2], terms[1]]) / pace
    side = (points - middle) @ across
    if len(points) >= MIN_BENT:
        # What's seen at once is an arc, not a line.
        terms = np.linalg.lstsq(np.column_stack([flat, side**2]), seconds - begin)[0]
    else:
        terms = np.append(terms, 0.0)
    path = FlightPath(begin, middle, across, terms, 0.0, float(side.min()), float(side.max()), float(seconds.min()), float(seconds.max()))
    return path._replace(off=SPARE * float(np.abs(path.times(points) - seconds).max()) + SPARE_S)


# When to read a flight: which, and from when to when.
type Look = tuple[int, float, float]


def passing(paths: dict[int, FlightPath | None], shape: shapely.Geometry) -> tuple[list[Look], list[Look]]:
    """When to read which flights to see part of a bridge: first the one that passed closest, and then others if that isn't enough.

    Those are the next closest, or if no other saw the whole of it, all that saw some.
    """
    corners = shapely.get_coordinates(shape)
    best: list[tuple[float, int]] = []
    some: list[int] = []
    looks: dict[int, Look] = {}
    for of, path in paths.items():
        if path is None:
            looks[of] = (of, -np.inf, np.inf)
            continue
        sides, times = path.sides(corners), path.times(corners)
        looks[of] = (of, float(times.min()) - path.off, float(times.max()) + path.off)
        if path.off > STEADY_S:
            continue
        if sides.max() >= path.low - INSIDE_FT and sides.min() <= path.high + INSIDE_FT:
            some.append(of)
        whole = sides.min() >= path.low + INSIDE_FT and sides.max() <= path.high - INSIDE_FT
        if whole and times.min() >= path.first - path.off and times.max() <= path.last + path.off:
            best.append((abs(float(sides.mean()) - (path.low + path.high) / 2), of))
    order = [of for _, of in sorted(best)]
    if not order:
        return [looks[of] for of in some or looks], []
    rest = order[1:2] or [of for of in some if of != order[0]] or [of for of in looks if of != order[0]]
    return [looks[order[0]]], [looks[of] for of in rest]


def put_right(look: Look, path: FlightPath | None, seconds: FloatArray, places: FloatArray) -> Look:
    """When to read a flight, by how far off its path is around then: `seconds` and `places` are of its first returns."""
    of, first, last = look
    if path is None or path.off > STEADY_S:
        return look
    near = (seconds >= first - AROUND_S) & (seconds <= last + AROUND_S)
    if np.count_nonzero(near) < 3:
        return look
    off = path.times(places[near]) - seconds[near]
    return of, first + path.off - float(off.max()) - CLOSE_S, last - path.off - float(off.min()) + CLOSE_S


def cut_up(shapes: list[shapely.Geometry]) -> list[shapely.Geometry]:
    """The shapes in pieces of a grid."""
    pieces: list[shapely.Geometry] = []
    for shape in shapes:
        west, south, east, north = shape.bounds
        for x in np.arange(west, east, PIECE_FT).tolist():
            for y in np.arange(south, north, PIECE_FT).tolist():
                piece = shapely.clip_by_rect(shape, x, y, x + PIECE_FT, y + PIECE_FT)
                if not piece.is_empty:
                    pieces.append(piece)
    return pieces


def chunks_during(at: npt.NDArray[np.int64], flight: npt.NDArray[np.int64], seconds: FloatArray, count: int, looks: list[Look]) -> dict[int, float]:
    """The chunks, of `count`, that can have returns from the times to read, and how much of each to read.

    `flight` and `seconds` are those of the first returns of the chunks `at`, so the chunks from one of those to the next were flown between their times.
    """

    def until(of: int, begin: float, end: float) -> float | None:
        """The last time needed of a flight between two."""
        ends = [min(last, end) for flown, first, last in looks if flown == of and begin <= last and end >= first]
        return max(ends, default=None)

    found: dict[int, float] = {}
    for i, (chunk, of, begin) in enumerate(zip(at.tolist(), flight.tolist(), seconds.tolist())):
        stop = int(at[i + 1]) if i + 1 < len(at) else count
        share = 0.0
        if i + 1 < len(at) and flight[i + 1] == of and seconds[i + 1] >= begin:
            end = float(seconds[i + 1])
            needed = until(of, begin, end)
            if needed is not None:
                share = min(1.0, (needed - begin) / (end - begin) + MORE) if stop == chunk + 1 and end > begin else 1.0
        # The flight ends or goes back in one of these, and what's next begins.
        elif until(of, begin, np.inf) is not None or (i + 1 < len(at) and until(int(flight[i + 1]), -np.inf, float(seconds[i + 1])) is not None):
            share = 1.0
        if share > 0:
            found |= dict.fromkeys(range(chunk, stop), share)
    return found


def close_look(at: npt.NDArray[np.int64], flight: npt.NDArray[np.int64], seconds: FloatArray, count: int, looks: list[Look]) -> list[int]:
    """The chunks to read the first returns of, to tell which are needed: those that should be, going by the ones around them, and the next."""
    possible = np.array(sorted(chunks_during(at, flight, seconds, count, looks)), np.int64)
    i = np.searchsorted(at, possible, side="right") - 1
    after = np.minimum(i + 1, len(at) - 1)
    steady = (flight[after] == flight[i]) & (seconds[after] > seconds[i])
    pace = (seconds[after] - seconds[i]) / np.maximum(at[after] - at[i], 1)
    begin = seconds[i] + pace * (possible - at[i])
    likely = np.zeros(len(possible), bool)
    for of, first, last in looks:
        # Half a chunk to each side, since they don't all take as long.
        likely |= (flight[i] == of) & (begin - pace / 2 <= last) & (begin + 1.5 * pace >= first)
    near = possible[likely | ~steady]
    return sorted({*near.tolist(), *np.minimum(near + 1, count - 1).tolist()})


def bridge_points(where: Place, shapes: list[shapely.Geometry], pool: ThreadPoolExecutor) -> tuple[laspy.ScaleAwarePointRecord, int]:
    """The returns of the chunks of a LAZ file that can be over a bridge, and how many bytes that took."""
    start, end, deflated = where
    if deflated:
        # Only small ones are.
        las = laspy.read(io.BytesIO(read(where)), laz_backend=laspy.LazBackend.Lazrs)
        return las.points, end - start
    head, tail = (part for part, _ in pool.map(fetch, (start, end - LAZ_TAIL_BYTES), (start + LAZ_HEAD_BYTES, end)))
    header = laspy.LasHeader.read_from(io.BytesIO(head))
    laszip = next(vlr for vlr in header.vlrs if vlr.user_id == "laszip encoded").record_data_bytes()
    data_at = header.offset_to_point_data
    # The points begin with where the table of the chunks' lengths is, which is the end of the file. Put the table right after that instead.
    table_at = int.from_bytes(head[data_at : data_at + 8], "little") - (end - start - LAZ_TAIL_BYTES)
    if table_at < 0 or data_at + 8 > len(head):
        raise ValueError("a LAZ file's header or table is longer than what was read")
    ending = io.BytesIO((8).to_bytes(8, "little") + tail[table_at:])
    table: list[tuple[int, int]] = lazrs.read_chunk_table(ending, lazrs.LazVlr(laszip))
    # The table gives every chunk the same number of returns, but the last has only what's left.
    table[-1] = (header.point_count - sum(count for count, _ in table[:-1]), table[-1][1])
    sizes = np.array([size for _, size in table])
    starts = start + data_at + 8 + np.concatenate([[0], np.cumsum(sizes)])
    size = header.point_format.size

    def points_of(shares: dict[int, float]) -> laspy.ScaleAwarePointRecord:
        """The returns from the start of each chunk, up to a share of it."""
        chunks = sorted(shares)
        counts = [math.ceil(table[c][0] * shares[c]) for c in chunks]
        # A little more than their share, since what's unpacked is a little ahead.
        lengths = [min(int(sizes[c]), math.ceil(int(sizes[c]) * (shares[c] + AHEAD))) for c in chunks]

        def unpack(c: int, count: int, length: int) -> npt.NDArray[np.uint8]:
            data = fetch(int(starts[c]), int(starts[c]) + length)[0]
            raw = np.zeros(count * size, np.uint8)
            try:
                lazrs.decompress_points_with_chunk_table(data, laszip, raw, [(count, length)])
            except lazrs.LazrsError:
                if length == sizes[c]:
                    raise
                return unpack(c, count, int(sizes[c]))
            return raw

        raw = np.concatenate([np.zeros(0, np.uint8), *pool.map(unpack, chunks, counts, lengths)])
        return laspy.ScaleAwarePointRecord(raw.view(header.point_format.dtype()), header.point_format, header.scales, header.offsets)

    def first_of(chunks: list[int]) -> laspy.ScaleAwarePointRecord:
        firsts = b"".join(pool.map(lambda c: fetch(int(starts[c]), int(starts[c]) + size)[0], chunks))
        return laspy.ScaleAwarePointRecord(np.frombuffer(firsts, header.point_format.dtype()), header.point_format, header.scales, header.offsets)

    first: dict[int, tuple[int, float, float, float]] = {}

    def probe(chunks: list[int]) -> tuple[npt.NDArray[np.int64], npt.NDArray[np.int64], FloatArray, FloatArray]:
        """Read the first returns of more chunks, and give all of those read: the chunks, and their flights, times, and places."""
        new = [chunk for chunk in chunks if chunk not in first]
        if new:
            returns = first_of(new)
            first.update(zip(new, zip(returns.point_source_id.tolist(), returns.gps_time.tolist(), np.asarray(returns.x).tolist(), np.asarray(returns.y).tolist())))
        at = np.array(sorted(first), np.int64)
        rows = [first[chunk] for chunk in at.tolist()]
        return at, np.array([row[0] for row in rows], np.int64), np.array([row[1] for row in rows]), np.array([row[2:] for row in rows])

    at, flight, seconds, places = probe(sorted({*range(0, len(table), PROBE_EVERY), len(table) - 1}))
    # Only the parts of bridges on this tile.
    inside = [part for shape in shapes if not (part := shapely.clip_by_rect(shape, *header.mins[:2], *header.maxs[:2])).is_empty]
    paths = {of: fit(places[flight == of], seconds[flight == of]) for of in np.unique(flight).tolist()}
    pieces = cut_up(inside)
    looks = [passing(paths, piece) for piece in pieces]
    taken = 0
    had: dict[int, float] = {}
    parts: list[laspy.ScaleAwarePointRecord] = []

    def look(wanted: list[Look]) -> None:
        nonlocal taken
        if not wanted:
            return
        at, flight, seconds, places = probe(close_look(*probe([])[:3], len(table), wanted))
        right = [put_right(one, paths[one[0]], seconds[flight == one[0]], places[flight == one[0]]) for one in wanted]
        shares = {c: share for c, share in chunks_during(at, flight, seconds, len(table), right).items() if share > had.get(c, 0.0)}
        had.update(shares)
        taken += int(sum(sizes[c] * min(1.0, share + AHEAD) for c, share in shares.items()))
        parts.append(points_of(shares))

    look([one for first, _ in looks for one in first])
    if parts:
        x, y = np.asarray(parts[0].x), np.asarray(parts[0].y)
        labeled = np.asarray(parts[0].classification) == BRIDGE_DECK
        x, y = x[labeled], y[labeled]
        look([one for piece, (_, then) in zip(pieces, looks) if np.count_nonzero(shapely.intersects_xy(piece, x, y)) < LABELED * piece.area for one in then])
    raw = np.concatenate([np.zeros(0, header.point_format.dtype()), *(part.array for part in parts)])
    points = laspy.ScaleAwarePointRecord(raw, header.point_format, header.scales, header.offsets)
    return points, taken + LAZ_HEAD_BYTES + LAZ_TAIL_BYTES + size * len(first)


def build(where: Place, shapes: list[shapely.Geometry], out: Path, pool: ThreadPoolExecutor) -> tuple[int, int]:
    """Write a tile's returns on bridges, and return how many there are, and the bytes read."""
    las, taken = bridge_points(where, shapes, pool)
    x, y = np.asarray(las.x), np.asarray(las.y)
    on = np.zeros(len(x), bool)
    for shape in shapes:
        west, south, east, north = shape.bounds
        near = np.flatnonzero((x >= west) & (x <= east) & (y >= south) & (y <= north))
        shapely.prepare(shape)
        on[near[shapely.intersects_xy(shape, x[near], y[near])]] = True
    kept: npt.NDArray[np.float64] = np.column_stack(
        [x[on], y[on], np.asarray(las.z)[on] * FT, np.asarray(las.classification)[on].astype(np.float64)]
    )
    partial = out.with_suffix(".part")
    with partial.open("wb") as f:
        np.save(f, kept)
    partial.rename(out)
    return len(kept), taken


OWN: list[ThreadPoolExecutor] = []


def build_alone(where: Place, shapes: list[shapely.Geometry], out: Path) -> tuple[int, int]:
    """`build`, in a process with its own threads and connections, which are kept from tile to tile."""
    if not OWN:
        OWN.append(ThreadPoolExecutor(REQUESTS))
    return build(where, shapes, out, OWN[0])


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("raw_dir", type=Path, help="from `deck_build.py`")
    parser.add_argument("out_dir", type=Path)
    parser.add_argument("--only", help="tiles to build, as `x_y` separated by commas (default all)")
    args = parser.parse_args()
    args.out_dir.mkdir(parents=True, exist_ok=True)

    to_feet = Transformer.from_crs(4326, EPSG, always_xy=True)

    def project(coords: npt.NDArray[np.float64]) -> npt.NDArray[np.float64]:
        lonlat = to_lonlat(coords)
        return np.column_stack(to_feet.transform(lonlat[:, 0], lonlat[:, 1]))

    outlines = [outline for outline in read_surveyed(args.raw_dir)[0] if outline.kind == "foot" and not outline.heights]
    tiles = by_tile([shapely.buffer(shapely.transform(outline.shape, project), SLACK_FT) for outline in outlines])
    where = places(args.out_dir / "places.json")
    only = None if args.only is None else set(re.split(",", args.only))
    todo = [
        tile for tile in sorted(tiles)
        if tile in where and (only is None or f"{tile[0]}_{tile[1]}" in only) and not (args.out_dir / f"{tile[0]}_{tile[1]}.npy").exists()
    ]
    size = sum(where[tile][1] - where[tile][0] for tile in todo) / 1e9
    print(f"{len(outlines)} footbridges on {len(tiles)} tiles, {len(set(tiles) - set(where))} of them without LiDAR; {len(todo)} to read, of {size:.1f} GB", flush=True)
    start = time.time()
    total = 0
    with ProcessPoolExecutor(TILES) as pool:
        jobs = {pool.submit(build_alone, where[tile], tiles[tile], args.out_dir / f"{tile[0]}_{tile[1]}.npy"): tile for tile in todo}
        for done, job in enumerate(as_completed(jobs), 1):
            tile = jobs[job]
            count, taken = job.result()
            total += taken
            print(f"tile {done}/{len(todo)} {tile[0]}_{tile[1]}: {count} returns from {taken / 1e6:.1f} MB, {total / 1e6:.0f} MB in all, {time.time() - start:.0f} s", flush=True)


if __name__ == "__main__":
    main()
