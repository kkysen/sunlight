"""Build the sidewalk shed bands from DOB's active shed permits and the walking tiles.

Fetches the BINs of active sidewalk shed permits (DOB NOW: Build, Approved Permits, `rbx6-tga4`),
then those buildings' footprints (`5zhs-2jue`),
and keeps each footprint side that faces a sidewalk in the walking tiles,
as a band reaching `--width-m` out from the wall.
Writes `<out_dir>/sheds.json`. See `SHEDS.md`.
"""

import argparse
import json
import math
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import UTC, datetime
from pathlib import Path
from typing import TypedDict

import numpy as np
import shapely

import tileformat as tf
import walkformat as wf

# A ring's points, as longitude and latitude in degrees.
type LonLats = list[tuple[float, float]]


class ShedSource(TypedDict):
    fetched: str


class ShedFile(TypedDict):
    format: str
    source: ShedSource
    polygons: list[list[list[int]]]


PERMITS_URL = "https://data.cityofnewyork.us/resource/rbx6-tga4.json"
FOOTPRINTS_URL = "https://data.cityofnewyork.us/resource/5zhs-2jue.json"
# BINs per footprint request, keeping the URL to a few KB.
BINS_PER_REQUEST = 300
# Walk edges a shed can be over: paths on foot, not crossings (in the street),
# street centerlines, or what's already covered, underground, or indoors.
WALK_KINDS = {"footway", "path", "pedestrian"}
SKIP_FLAGS = ["crossing", "street", "covered", "tunnel", "indoor", "bridge"]
# Shortest stretch of sidewalk inside a footprint side's band for that side to count as facing it.
MIN_SIDEWALK_M = 3.0
# Footprint sides are simplified to this tolerance first, dropping jogs in the wall.
SIMPLIFY_M = 0.5
# Only walk edge within this angle of parallel to a side counts as sidewalk along it,
# like `WALK.md`'s test for a sidewalk: a path running into the wall (to a side door) doesn't.
MAX_ANGLE_DEG = 30.0
# Fewer than these means a broken query or a bad join, not a quiet day:
# the active-permit query in this script found 6,300 distinct BINs with active sheds when run on 2026-11-28
# (recorded in `SHEDS.md`).
# Failing the build deploys no sheds, which beats deploying a few.
MIN_BINS = 1000
MIN_SHEDS = 300


def fetch_json(url: str, params: dict[str, str]) -> list[dict[str, object]]:
    full = url + "?" + urllib.parse.urlencode(params)
    for attempt in range(5):
        try:
            with urllib.request.urlopen(full, timeout=300) as response:
                rows = json.loads(response.read().decode("utf-8"))
                assert isinstance(rows, list)
                # A full page means Socrata cut the result off at `$limit`: fewer sheds, silently.
                if len(rows) >= int(params["$limit"]):
                    raise RuntimeError(f"{full} returned {len(rows)} rows, its $limit, so rows were cut off")
                return rows
        except urllib.error.HTTPError as error:
            # A rejected request (bad query, gone dataset) won't pass on a retry; only 429 is worth waiting out.
            if 400 <= error.code < 500 and error.code != 429:
                raise
            print(f"retry {attempt + 1} after {error}", flush=True)
            if attempt == 4:
                break
            retry_after = error.headers.get("Retry-After") if error.code == 429 and error.headers else None
            time.sleep(int(retry_after) if retry_after and retry_after.isdigit() else 5 * (attempt + 1))
        except OSError as error:
            print(f"retry {attempt + 1} after {error}", flush=True)
            if attempt == 4:
                break
            time.sleep(5 * (attempt + 1))
    raise RuntimeError(f"failed to fetch {full}")


def require_plausible(count: int, minimum: int, what: str) -> None:
    if count < minimum:
        raise RuntimeError(f"only {count} {what}, fewer than the {minimum} a working build finds")


def active_shed_bins(today: str) -> list[int]:
    """Distinct BINs with an issued, unexpired sidewalk shed permit."""
    rows = fetch_json(
        PERMITS_URL,
        {
            "$select": "bin",
            "$group": "bin",
            "$where": (
                "work_type = 'Sidewalk Shed' AND permit_status = 'Permit Issued'"
                f" AND expired_date > '{today}'"
            ),
            "$limit": "100000",
        },
    )
    bins = set()
    for row in rows:
        value = str(row.get("bin", ""))
        # A borough's placeholder BIN (1000000, 2000000, ...) names no building.
        if value.isdigit() and int(value) % 1_000_000 != 0:
            bins.add(int(value))
    require_plausible(len(bins), MIN_BINS, "BINs with active sheds")
    return sorted(bins)


def footprints(bins: list[int]) -> dict[int, list[list[list[list[float]]]]]:
    """MultiPolygon coordinates (lon, lat) of each BIN's footprints."""
    found: dict[int, list[list[list[list[float]]]]] = {}
    for start in range(0, len(bins), BINS_PER_REQUEST):
        chunk = bins[start : start + BINS_PER_REQUEST]
        rows = fetch_json(
            FOOTPRINTS_URL,
            {
                "$select": "bin,the_geom",
                "$where": f"bin in ({','.join(str(b) for b in chunk)})",
                "$limit": "100000",
            },
        )
        for row in rows:
            geom = row.get("the_geom")
            if not isinstance(geom, dict) or geom.get("type") != "MultiPolygon":
                continue
            found.setdefault(int(str(row["bin"])), []).extend(geom["coordinates"])
    return found


def sidewalk_lines(walk_dir: Path, tiles: set[tuple[int, int]]) -> list[shapely.LineString]:
    """Walk edges a shed can be over, in world units, from the given zoom-15 tiles."""
    skip = 0
    for name in SKIP_FLAGS:
        skip |= wf.FLAG_BIT[name]
    kinds = {wf.KINDS.index(k) for k in WALK_KINDS}
    kind_mask = (1 << wf.KIND_BITS) - 1
    lines = []
    for tx, ty in sorted(tiles):
        path = walk_dir / str(tf.TILE_ZOOM) / str(tx) / f"{ty}.bin"
        if not path.exists():
            continue
        tile = wf.decode_tile(path.read_bytes())
        origin = np.array([tx * tf.TILE_UNITS, ty * tf.TILE_UNITS], dtype=np.int64)
        for edge in tile.edges:
            if edge.kind_flags & skip or (edge.kind_flags & kind_mask) not in kinds:
                continue
            coords = np.vstack([tile.nodes[edge.a], edge.interior, tile.nodes[edge.b]]) + origin
            lines.append(shapely.LineString(coords))
    return lines


def tiles_around(bounds: tuple[float, float, float, float], pad: float) -> set[tuple[int, int]]:
    """Zoom-15 tiles within `pad` world units of the bounds `(minx, miny, maxx, maxy)`."""
    minx, miny, maxx, maxy = bounds
    return {
        (tx, ty)
        for tx in range(int((minx - pad) // tf.TILE_UNITS), int((maxx + pad) // tf.TILE_UNITS) + 1)
        for ty in range(int((miny - pad) // tf.TILE_UNITS), int((maxy + pad) // tf.TILE_UNITS) + 1)
    }


def read_max_overhang_m(walk_dir: Path) -> float:
    """How far a walk edge can reach past its tile, from `<walk_dir>/manifest.json`."""
    path = walk_dir / "manifest.json"
    try:
        manifest = json.loads(path.read_text())
        return float(manifest["maxOverhangM"])
    except (OSError, KeyError, TypeError, ValueError) as error:
        raise SystemExit(f"{path} has no usable `maxOverhangM`: {error!r}") from error


def side_bands(ring: np.ndarray, width_units: float) -> list[shapely.Polygon]:
    """A band beside each side of a closed ring whose interior is on its left, on the outside.

    One per side, in order; an empty polygon for a side of no length.
    The bands decide which sides are kept;
    the cover itself comes from the run buffers in `shed_cover`.
    """
    bands = []
    for i in range(len(ring) - 1):
        a = ring[i]
        b = ring[i + 1]
        d = b - a
        length = math.hypot(d[0], d[1])
        if length == 0:
            bands.append(shapely.Polygon())
            continue
        # Outward normal of a ring whose interior is on its left.
        n = np.array([d[1], -d[0]]) / length * width_units
        bands.append(shapely.Polygon([a, b, b + n, a + n]))
    return bands


def parallel_length(line: shapely.LineString, band: shapely.Polygon, direction: np.ndarray) -> float:
    """Length of `line` inside `band` that runs within `MAX_ANGLE_DEG` of parallel to the unit `direction`."""
    min_cos = math.cos(math.radians(MAX_ANGLE_DEG))
    total = 0.0
    inside = shapely.intersection(line, band)
    for piece in getattr(inside, "geoms", [inside]):
        if not isinstance(piece, shapely.LineString):
            continue
        xy = np.asarray(piece.coords)
        for a, b in zip(xy[:-1], xy[1:], strict=True):
            d = b - a
            length = math.hypot(d[0], d[1])
            if length > 0 and abs(d[0] * direction[0] + d[1] * direction[1]) >= min_cos * length:
                total += length
    return total


def kept_runs(ring: np.ndarray, is_kept: list[bool]) -> list[np.ndarray] | None:
    """The points of each run of consecutive kept sides of a closed ring, wrapping past the start.

    None when every side is kept: the whole ring is one loop.
    """
    count = len(is_kept)
    if all(is_kept):
        return None
    # Start just after a side that isn't kept, so no run straddles the start.
    start = is_kept.index(False) + 1
    runs: list[np.ndarray] = []
    current: list[int] = []
    for step in range(count):
        i = (start + step) % count
        if is_kept[i]:
            current.append(i)
        elif current:
            runs.append(_run_points(ring, current, count))
            current = []
    if current:
        runs.append(_run_points(ring, current, count))
    return runs


def _run_points(ring: np.ndarray, sides: list[int], count: int) -> np.ndarray:
    return np.vstack([ring[sides[0]], *(ring[(i + 1) % count][None, :] for i in sides)])


def shed_cover(
    shape: shapely.Geometry,
    lines: list[shapely.LineString],
    line_tree: shapely.STRtree,
    mpu: float,
    width_m: float,
) -> tuple[shapely.Geometry | None, int]:
    """The ground a building's shed covers, in world units, and how many footprint sides it runs along.

    A side counts when at least `MIN_SIDEWALK_M` of sidewalk, running along the side,
    goes through the band reaching `width_m` out from it; the cover is those bands, less the building itself.
    None when no side faces a sidewalk.
    """
    width_units = width_m / mpu
    min_units = MIN_SIDEWALK_M / mpu
    simple = shapely.simplify(shape, SIMPLIFY_M / mpu)
    pieces = []
    sides = 0
    for polygon in getattr(simple, "geoms", [simple]):
        if not isinstance(polygon, shapely.Polygon) or polygon.is_empty:
            continue
        # Counterclockwise as plain x, y: the interior is on the left of each side.
        exterior = np.asarray(shapely.orient_polygons(polygon, exterior_cw=False).exterior.coords)
        is_kept = []
        for i, band in enumerate(side_bands(exterior, width_units)):
            if band.is_empty:
                is_kept.append(False)
                continue
            d = exterior[i + 1] - exterior[i]
            length = math.hypot(d[0], d[1])
            near = line_tree.query(band, predicate="intersects")
            reach = sum(parallel_length(lines[j], band, d / length) for j in near)
            is_kept.append(reach >= min_units)
        if not any(is_kept):
            continue
        sides += sum(is_kept)
        # Each run of kept sides is buffered as one line, so the shed wraps a convex corner
        # (a band per side would leave a width by width gap there).
        runs = kept_runs(exterior, is_kept)
        if runs is None:
            pieces.append(shapely.buffer(shapely.Polygon(exterior), width_units, join_style="mitre", mitre_limit=2.0))
        for run in runs or []:
            # Negative is the right of the line, the outside of a ring with its interior on the left.
            pieces.append(shapely.buffer(shapely.LineString(run), -width_units, single_sided=True, join_style="mitre", mitre_limit=2.0))
    if not pieces:
        return None, 0
    # The shed is over the sidewalk, not the building.
    cover = shapely.difference(shapely.union_all(pieces), shape)
    return shapely.simplify(cover, 0.2 / mpu), sides


def served_sheds(polygons: list[list[LonLats]], fetched: str) -> ShedFile:
    """The bands as the app reads them (`SHEDS.md`, "Output"): each ring a flat list of deltas in 1e-6 degrees.

    Each point is from the one before it in the whole file, across rings and polygons, and the first from (0, 0).
    """
    last_x = last_y = 0
    packed: list[list[list[int]]] = []
    for polygon in polygons:
        rings: list[list[int]] = []
        for ring in polygon:
            deltas: list[int] = []
            for lon, lat in ring:
                x, y = round(lon * 1e6), round(lat * 1e6)
                deltas += [x - last_x, y - last_y]
                last_x, last_y = x, y
            rings.append(deltas)
        packed.append(rings)
    return {"format": "sheds-2", "source": {"fetched": fetched}, "polygons": packed}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("walk_dir", type=Path, help="walking tiles (`<walk_dir>/15/<x>/<y>.bin`)")
    parser.add_argument("out_dir", type=Path)
    parser.add_argument("--width-m", type=float, default=5.0, help="how far a shed reaches out from the wall")
    args = parser.parse_args()

    now = datetime.now(UTC)
    bins = active_shed_bins(now.strftime("%Y-%m-%d"))
    print(f"{len(bins)} BINs with active sheds", flush=True)
    found = footprints(bins)
    print(f"{len(found)} of them have footprints", flush=True)

    # Enough for finding the walking tiles near each building:
    # the shed band, plus how far an edge can hang over its tile, plus 1 m of slack.
    width_units = args.width_m / tf.meters_per_unit(40.7)
    pad = width_units + (read_max_overhang_m(args.walk_dir) + 1.0) / tf.meters_per_unit(40.7)
    # Footprints per BIN, in world units (x east, y south).
    shapes: dict[int, shapely.MultiPolygon] = {}
    tiles: set[tuple[int, int]] = set()
    for b, polygons in found.items():
        parts = []
        for polygon in polygons:
            rings = []
            for ring in polygon:
                lonlat = np.array(ring, dtype=np.float64)
                x, y = tf.lonlat_to_units(lonlat[:, 0], lonlat[:, 1])
                rings.append(np.column_stack([x, y]))
            parts.append(shapely.Polygon(rings[0], rings[1:]))
        shape = shapely.make_valid(shapely.MultiPolygon(parts)) if parts else None
        if shape is None or shape.is_empty:
            continue
        shapes[b] = shape
        tiles |= tiles_around(shape.bounds, pad)

    lines = sidewalk_lines(args.walk_dir, tiles)
    print(f"{len(lines)} sidewalk edges in {len(tiles)} tiles", flush=True)
    line_tree = shapely.STRtree(lines)

    sheds = 0
    bands: list[list[LonLats]] = []
    sides_kept = 0
    for shape in shapes.values():
        center = shape.centroid
        lat = float(tf.units_to_lonlat(np.array([center.x]), np.array([center.y]))[1][0])
        mpu = tf.meters_per_unit(lat)
        cover, sides = shed_cover(shape, lines, line_tree, mpu, args.width_m)
        if cover is None:
            continue
        sides_kept += sides
        before = len(bands)
        for part in getattr(cover, "geoms", [cover]):
            if not isinstance(part, shapely.Polygon) or part.area * mpu * mpu < 1.0:
                continue
            rings: list[LonLats] = []
            for ring in [part.exterior, *part.interiors]:
                xy = np.asarray(ring.coords)[:-1]
                lon, lat = tf.units_to_lonlat(xy[:, 0], xy[:, 1])
                rings.append(list(zip(lon.tolist(), lat.tolist(), strict=True)))
            bands.append(rings)
        sheds += len(bands) > before

    require_plausible(sheds, MIN_SHEDS, "sheds over a sidewalk")
    args.out_dir.mkdir(parents=True, exist_ok=True)
    out = served_sheds(bands, now.strftime("%Y-%m-%dT%H:%M:%SZ"))
    path = args.out_dir / "sheds.json"
    path.write_text(json.dumps(out, separators=(",", ":")) + "\n")
    print(
        f"{sheds} sheds over a sidewalk ({sides_kept} footprint sides), {path.stat().st_size:,} bytes",
        flush=True,
    )


if __name__ == "__main__":
    main()
