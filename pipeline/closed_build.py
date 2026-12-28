"""Areas that OpenStreetMap has as closed to the public, for the app to walk through once its visitor has been inside one.

They're in a file of their own, `closed.json` beside the walking tiles, and not in the tiles:
a copy of the app from before this would otherwise route through them. See `WALK.md`, "Closed areas".
"""

import argparse
import collections
import json
import math
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import TypedDict

import numpy as np
import numpy.typing as npt
import osmium
import shapely
from osmium.geom import WKBFactory

import tileformat as tf
import walkformat as wf
from cities import CITIES, City, add_city_argument
from walk_build import ACCESS_NO, FOOT_NO, FOOT_YES, ROADS, UnionFind, classify, polyline_m, split_polyline
from walk_lawns import BARRIERS

type FloatArray = npt.NDArray[np.float64]

FILE = "closed.json"
FORMAT = "closed-1"
# How far a closed path reaches to each side for a visitor to be on it, and how far from every open path they must be:
# a phone's location is off by about this much, and it shouldn't take the sidewalk along a fence for the inside of it.
REACH_M = 15.0
# How far a closed path can end from an open one that it shares a point with in OpenStreetMap, whose streets the walking graph may leave out.
JOIN_M = 3.0
# Areas with shorter paths in all, or with less room to be inside, aren't worth a walk through.
LEAST_PATHS_M = 100.0
LEAST_INSIDE_M2 = 400.0
MAX_EDGE_M = 50.0
SIMPLIFY_PATH_M = 0.5
SIMPLIFY_INSIDE_M = 2.0
# Per degree, about 1 m.
DEGREE_STEPS = 1e5
# Closed, but not ground that's walked through.
NOT_GROUND = ("building", "building:part", "natural", "indoor", "highway", "aeroway")
# What a closed way goes through only where there's a gate, so being on one side of it says nothing about the other.
GATES = BARRIERS | {"gate", "lift_gate", "swing_gate", "sliding_gate", "bump_gate", "wicket_gate", "hampshire_gate", "turnstile", "full-height_turnstile", "door"}
NOT_WALKED = wf.FLAG_BIT["tunnel"] | wf.FLAG_BIT["indoor"]


class ClosedArea(TypedDict):
    # Polygons, each an outer ring and then its holes, not closed.
    inside: list[list[list[int]]]
    # Each its `kindFlags`, then its points.
    paths: list[list[int]]
    # The points of `paths` where an open path is.
    joins: list[int]
    # The area whose gate leads out of this one, if no open path does: it opens along with this one.
    through: int | None


class ClosedFile(TypedDict):
    format: str
    areas: list[ClosedArea]


@dataclass
class Piece:
    """A closed way's piece, up to the open ways and the gates it goes through."""

    flags: int
    refs: list[int]
    lonlat: FloatArray


@dataclass
class ClosedWays:
    pieces: list[Piece]
    areas: list[shapely.Geometry]
    # The OSM nodes that an open way goes through.
    open_nodes: set[int]
    gates: set[int]


def closed_flags(tags: Mapping[str, str]) -> int | None:
    """The `kindFlags` a way closed to the public would have if it weren't, else `None`."""
    foot = tags.get("foot")
    if foot not in FOOT_NO and (tags.get("access") not in ACCESS_NO or foot in FOOT_YES):
        return None
    # Closed to people on foot, and not to all: a road for cars, which a visitor may well be in one on.
    if foot in FOOT_NO and tags.get("highway", "").removesuffix("_link") in ROADS:
        return None
    flags, _ = classify({key: value for key, value in tags.items() if key not in ("foot", "access")})
    return None if flags < 0 or flags & NOT_WALKED else flags


def split_at(refs: list[int], lonlat: FloatArray, at: set[int], flags: int) -> list[Piece]:
    """A way cut at the nodes in `at`."""
    cuts = [0, *(i for i in range(1, len(refs) - 1) if refs[i] in at), len(refs) - 1]
    return [Piece(flags, refs[a : b + 1], lonlat[a : b + 1]) for a, b in zip(cuts, cuts[1:], strict=False)]


def read_closed(pbf: Path, city: City) -> ClosedWays:
    box = shapely.box(*city.bbox)
    west, south, east, north = city.bbox
    shapes = WKBFactory()
    ways: list[tuple[int, list[int], FloatArray]] = []
    areas: list[shapely.Geometry] = []
    open_nodes: set[int] = set()
    gates: set[int] = set()
    for item in osmium.FileProcessor(str(pbf)).with_areas(osmium.filter.KeyFilter("access")).with_filter(
        osmium.filter.KeyFilter("access", "highway", "barrier")
    ):
        if item.is_area():
            parking = item.tags.get("amenity", "").startswith("parking")
            if item.tags.get("access") in ACCESS_NO and not parking and not any(key in item.tags for key in NOT_GROUND):
                shape = shapely.from_wkb(shapes.create_multipolygon(item))
                if box.intersects(shape):
                    areas.append(shape)
        elif item.tags.get("barrier") in GATES and (item.is_node() or item.is_way()):
            gates.update([item.id] if item.is_node() else [node.ref for node in item.nodes])
        elif item.is_way() and "highway" in item.tags and len(item.nodes) > 1:
            if not all(node.location.valid() for node in item.nodes):
                continue
            first = item.nodes[0]
            if not (west < first.lon < east and south < first.lat < north):
                continue
            tags = {tag.k: tag.v for tag in item.tags}
            refs = [node.ref for node in item.nodes]
            flags = closed_flags(tags)
            if flags is not None:
                ways.append((flags, refs, np.array([(node.lon, node.lat) for node in item.nodes])))
            elif classify(tags)[0] >= 0 or tags.get("access") not in ACCESS_NO:
                open_nodes.update(refs)
    cuts = open_nodes | gates
    pieces = [piece for flags, refs, lonlat in ways for piece in split_at(refs, lonlat, cuts, flags)]
    return ClosedWays(pieces, areas, open_nodes, gates)


def open_paths(walk_dir: Path) -> npt.NDArray[np.object_]:
    """The walking graph's edges, as lines in world units."""
    lines: list[shapely.LineString] = []
    for path in sorted(walk_dir.glob("*/*/*.bin")):
        tile = wf.decode_tile(path.read_bytes())
        corner = np.array([tile.x, tile.y]) * tf.TILE_UNITS
        lines.extend(
            shapely.LineString(np.vstack([tile.nodes[edge.a], edge.interior, tile.nodes[edge.b]]) + corner)
            for edge in tile.edges
        )
    return np.array(lines, dtype=object)


def group(closed: ClosedWays) -> list[list[int]]:
    """The pieces that are closed together: what meets with no open way or gate between."""
    shut = sorted({ref for piece in closed.pieces for ref in piece.refs} - closed.open_nodes - closed.gates)
    # The pieces, then the nodes.
    node = {ref: len(closed.pieces) + i for i, ref in enumerate(shut)}
    together = UnionFind(len(closed.pieces) + len(shut))
    for i, piece in enumerate(closed.pieces):
        for ref in piece.refs:
            if ref in node:
                together.union(i, node[ref])
    groups: dict[int, list[int]] = collections.defaultdict(list)
    for i in range(len(closed.pieces)):
        groups[together.find(i)].append(i)
    return list(groups.values())


def ways_out(gates_of: list[set[int]], is_joined: list[bool]) -> dict[int, int | None]:
    """The groups that lead to an open path through as few gates as there can be, each with the next group on the way, if any."""
    beside: dict[int, list[int]] = collections.defaultdict(list)
    for i, gates in enumerate(gates_of):
        for gate in gates:
            beside[gate].append(i)
    out: dict[int, int | None] = {i: None for i, joined in enumerate(is_joined) if joined}
    queue = collections.deque(out)
    while queue:
        i = queue.popleft()
        for k in (k for gate in sorted(gates_of[i]) for k in beside[gate]):
            if k not in out:
                out[k] = i
                queue.append(k)
    return out


def grounds_of(outlines: npt.NDArray[np.object_], lines: npt.NDArray[np.object_], groups: list[list[int]], tree: shapely.STRtree, reach: float) -> dict[int, list[shapely.Geometry]]:
    """Each group's ground in the closed outlines, where open paths are at least `reach` away.

    What open paths cut an outline into are apart, and each is the ground of the group with the most paths in it. None overlap.
    """
    group_of = {k: i for i, pieces in enumerate(groups) for k in pieces}
    lengths = shapely.length(lines)
    middles = shapely.line_interpolate_point(lines, 0.5, normalized=True)
    within: dict[int, list[int]] = collections.defaultdict(list)
    for piece, outline in shapely.STRtree(outlines).query(middles, predicate="within").T.tolist():
        within[outline].append(piece)
    grounds: dict[int, list[shapely.Geometry]] = collections.defaultdict(list)
    # An outline within another is apart from the rest of that one.
    order = sorted(within, key=lambda k: shapely.area(outlines[k]))
    overlaps: dict[int, list[int]] = collections.defaultdict(list)
    for i, k in shapely.STRtree(outlines[order]).query(outlines[order], predicate="intersects").T.tolist():
        if k < i:
            overlaps[i].append(k)
    for i, outline in enumerate(order):
        around = tree.geometries[tree.query(outlines[outline], predicate="dwithin", distance=reach)]
        cut = shapely.union_all([*shapely.buffer(around, reach, quad_segs=2), *outlines[order][overlaps[i]]])
        for part in polygons(shapely.difference(outlines[outline], cut)):
            meters_in: collections.Counter[int] = collections.Counter()
            inside = np.array(within[outline])
            for piece in inside[shapely.intersects(part, lines[inside])].tolist():
                meters_in[group_of[piece]] += lengths[piece]
            if meters_in:
                grounds[meters_in.most_common(1)[0][0]].append(part)
    return grounds


def steps(xy: FloatArray) -> npt.NDArray[np.int64]:
    """World units as the file's whole steps of a degree."""
    return np.rint(np.column_stack(tf.units_to_lonlat(xy[:, 0], xy[:, 1])) * DEGREE_STEPS).astype(np.int64)


def flat(points: npt.NDArray[np.int64]) -> list[int]:
    """Points as the first one and then each one's change from the one before."""
    return np.diff(points, axis=0, prepend=np.zeros((1, 2), np.int64)).ravel().tolist()


def polygons(shape: shapely.Geometry) -> list[shapely.Polygon]:
    return [part for part in shapely.get_parts(shape) if isinstance(part, shapely.Polygon) and not part.is_empty]


def closed_areas(closed: ClosedWays, paths: npt.NDArray[np.object_], meters: float) -> list[ClosedArea]:
    """Each group of closed ways that leads to the open `paths`. `meters` is a world unit's."""

    def units(lonlat: FloatArray) -> FloatArray:
        return np.column_stack(tf.lonlat_to_units(lonlat[:, 0], lonlat[:, 1]))

    def joins(pieces: list[int]) -> list[tuple[int, int]]:
        ends: dict[tuple[int, int], shapely.Point] = {}
        for piece in (closed.pieces[k] for k in pieces):
            for end in (0, -1):
                if piece.refs[end] in closed.open_nodes:
                    point = units(piece.lonlat[[end]])
                    x, y = steps(point)[0].tolist()
                    ends[(x, y)] = shapely.Point(point[0])
        return sorted(at for at, point in ends.items() if len(tree.query(point, predicate="dwithin", distance=JOIN_M / meters)) > 0)

    def cut_paths(pieces: list[int]) -> list[list[int]]:
        # Where they meet each other, so that the app joins them by their ends alone.
        uses = collections.Counter(ref for k in pieces for ref in closed.pieces[k].refs)
        shared = {ref for ref, count in uses.items() if count > 1}
        return [
            [part.flags, *flat(points)]
            for piece in (closed.pieces[k] for k in pieces)
            for part in split_at(piece.refs, piece.lonlat, shared, piece.flags)
            for points in map(steps, short(units(part.lonlat), meters))
            # What's no longer than a step is one point, and what it joined meets there.
            if np.ptp(points, axis=0).any()
        ]

    reach = REACH_M / meters
    lines = np.array([shapely.LineString(units(piece.lonlat)) for piece in closed.pieces], dtype=object)
    outlines = np.array([shapely.transform(area, units) for area in closed.areas], dtype=object)
    tree = shapely.STRtree(paths)
    groups = group(closed)
    joined = [joins(pieces) for pieces in groups]
    gates = closed.gates - closed.open_nodes
    out_by = ways_out([{ref for k in pieces for ref in closed.pieces[k].refs if ref in gates} for pieces in groups], [len(near) > 0 for near in joined])
    grounds = grounds_of(outlines, lines, groups, tree, reach)
    reaches = np.array([shapely.union_all(shapely.buffer(lines[pieces], reach, quad_segs=2)) for pieces in groups], dtype=object)
    others = shapely.STRtree(reaches)
    insides: dict[int, list[shapely.Polygon]] = {}
    for i, pieces in enumerate(groups):
        if i not in out_by or shapely.length(lines[pieces]).sum() * meters < LEAST_PATHS_M:
            continue
        whole = shapely.union_all([reaches[i], *grounds.get(i, [])])
        around = tree.query(whole, predicate="dwithin", distance=reach)
        beside = [k for k in others.query(whole, predicate="intersects").tolist() if k != i]
        # Somewhere that could be in either of two, being there says nothing about which is open.
        elsewhere = [*shapely.buffer(paths[around], reach, quad_segs=2), *reaches[beside]]
        inside = shapely.simplify(shapely.difference(whole, shapely.union_all(elsewhere)), SIMPLIFY_INSIDE_M / meters)
        kept = [part for part in polygons(inside) if part.area * meters**2 >= LEAST_INSIDE_M2]
        if kept:
            insides[i] = kept
    # And the ones on their ways out, which can be too small to be found inside.
    needed: dict[int, int] = {}
    for start in insides:
        i: int | None = start
        while i is not None and i not in needed:
            needed[i] = len(needed)
            i = out_by[i]
    return [
        {
            "inside": [
                [flat(steps(shapely.get_coordinates(ring)[:-1])) for ring in (part.exterior, *part.interiors)]
                for part in insides.get(i, [])
            ],
            "paths": cut_paths(groups[i]),
            "joins": flat(np.array(joined[i], dtype=np.int64).reshape(-1, 2)),
            "through": None if (way := out_by[i]) is None else needed[way],
        }
        for i in needed
    ]


def short(xy: FloatArray, meters: float) -> list[FloatArray]:
    """A path, simplified, in pieces as short as the walking tiles' edges."""
    line = shapely.get_coordinates(shapely.simplify(shapely.LineString(xy), SIMPLIFY_PATH_M / meters))
    return split_polyline(line, max(1, math.ceil(polyline_m(line) / MAX_EDGE_M)))


def join_files(files: Iterable[ClosedFile]) -> ClosedFile:
    """One file of every city's."""
    files = list(files)
    if any(file["format"] != FORMAT for file in files):
        raise ValueError("the closed areas have different formats")
    areas: list[ClosedArea] = []
    for file in files:
        # They're numbered by their place in the file.
        first = len(areas)
        areas.extend({**area, "through": None if area["through"] is None else area["through"] + first} for area in file["areas"])
    return {"format": FORMAT, "areas": areas}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pbf", type=Path, help="the `.osm.pbf` extract that the walking tiles are from")
    parser.add_argument("walk_dir", type=Path, help=f"the walking tiles, where `{FILE}` goes too")
    add_city_argument(parser)
    args = parser.parse_args()
    city = CITIES[args.city]
    closed = read_closed(args.pbf, city)
    print(f"{len(closed.pieces)} pieces of closed ways and {len(closed.areas)} closed areas", flush=True)
    areas = closed_areas(closed, open_paths(args.walk_dir), tf.meters_per_unit(city.lat))
    document: ClosedFile = {"format": FORMAT, "areas": areas}
    size = (args.walk_dir / FILE).write_text(json.dumps(document, separators=(",", ":")) + "\n", encoding="utf-8")
    count = sum(len(area["inside"]) > 0 for area in areas)
    print(f"{count} areas to walk through once inside, {size / 1000:.0f} kB")


if __name__ == "__main__":
    main()
