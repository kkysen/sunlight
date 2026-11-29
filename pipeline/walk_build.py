"""Turn the OpenStreetMap extract into `SLW1` walking graph tiles and a manifest.

Reads the `.osm.pbf` written by `walk_download.py` in one pass,
keeps the walkable ways (see `classify`) with at least one node inside New York City,
splits them into edges at every node shared with another walkable way
and then into pieces of at most `--max-edge-m` meters,
assigns each edge to the zoom-15 tile containing the midpoint of its two end nodes,
and writes `<out>/15/<x>/<y>.bin` plus `<out>/manifest.json`.
Also writes, in `<debug>`, `stats.json` (counts and the reasons ways were dropped),
`boroughs.json` (borough outlines as WKT, for `walk_check.py`),
`edge_ways.json` (each tile's OSM way IDs, in edge order),
`ways.json` (the name and `highway` of every kept way),
`dropped.json` (the name, `highway`, and reason of every dropped way with a name),
and `build-stamp.json`.

The build is skipped when `build-stamp.json` shows the same input (its MD5),
the same scripts (a hash of this file, `walkformat.py`, and `tileformat.py`),
and the same options as last time, unless `--force` is given.
"""

import argparse
import collections
import hashlib
import heapq
import json
import math
import shutil
import time
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import osmium
import shapely
import shapely.ops

import tileformat as tf
import walkformat as wf

NYC_RELATION = 175905
BOROUGH_RELATIONS = {
    8398124: "Manhattan",
    9691750: "Brooklyn",
    9691819: "Queens",
    9691916: "Bronx",
    9691948: "Staten Island",
}
# A loose box around NYC, to skip the rest of the state before the exact boundary test.
NYC_BBOX = (-74.30, 40.45, -73.65, 40.95)

FOOT_YES = {"yes", "designated", "permissive", "official"}
FOOT_NO = {"no", "private"}
ACCESS_NO = {"no", "private"}
# Roads that carry traffic: walked along their centerline when they have no separately mapped sidewalk.
ROADS = {"residential", "unclassified", "service", "tertiary", "secondary", "primary", "trunk", "road", "living_street"}
# Busy roads where walking in the road is not an option, so an explicit `sidewalk=no` excludes them.
BUSY_ROADS = {"tertiary", "secondary", "primary", "trunk"}
# Paths for other traffic, walkable only when foot traffic is explicitly allowed.
FOOT_ONLY_IF_ALLOWED = {"cycleway", "bridleway", "motorway", "trunk"}
NOT_NO = {"no", "false", "0"}

KIND_INDEX = {name: i for i, name in enumerate(wf.KINDS)}
SEPARATE_SIDEWALKS = "sidewalks mapped separately"

Tags = dict[str, str]


def sidewalk_sides(tags: Tags) -> tuple[str | None, str | None]:
    """The sidewalk on the (left, right) of a road: `yes`, `no`, `separate`, or None if untagged."""
    left: str | None = None
    right: str | None = None
    match tags.get("sidewalk"):
        case "both" | "yes":
            left = right = "yes"
        case "left":
            left, right = "yes", "no"
        case "right":
            left, right = "no", "yes"
        case "no" | "none":
            left = right = "no"
        case "separate":
            left = right = "separate"
        case _:
            pass
    if (both := tags.get("sidewalk:both")) is not None:
        left = right = both
    left = tags.get("sidewalk:left", left)
    right = tags.get("sidewalk:right", right)
    return left, right


def classify(tags: Tags) -> tuple[int, str]:
    """A way's `kindFlags`, or -1 and the reason it isn't walkable."""
    highway = tags.get("highway", "")
    base = highway.removesuffix("_link")
    if base not in KIND_INDEX:
        return -1, f"highway={highway}"
    foot = tags.get("foot")
    if foot in FOOT_NO:
        return -1, f"foot={foot}"
    left, right = sidewalk_sides(tags)
    if base in ROADS and (
        foot == "use_sidepath"
        # A sidewalk mapped as its own way stands in for the road on that side;
        # the road is dropped once neither side is left to walk along it.
        or (left in ("separate", "no") and right in ("separate", "no") and "separate" in (left, right))
    ):
        # Checked before the access and foot rules, so the intersections of
        # such a road still get corner links through `Extract.separate_streets`.
        return -1, SEPARATE_SIDEWALKS
    if foot == "use_sidepath":
        return -1, f"foot={foot}"
    access = tags.get("access")
    if access in ACCESS_NO and foot not in FOOT_YES:
        return -1, f"access={access}"
    if tags.get("service") == "drive-through":
        return -1, "service=drive-through"
    has_sidewalk = "yes" in (left, right)
    if base in FOOT_ONLY_IF_ALLOWED and foot not in FOOT_YES and not (base == "trunk" and has_sidewalk):
        return -1, f"highway={base} without foot access"
    flags = 0
    if base in ROADS:
        if base in BUSY_ROADS and left == "no" and right == "no" and foot not in FOOT_YES:
            return -1, f"highway={base} with sidewalk=no"
        flags |= wf.FLAG_BIT["street"]
    footway = tags.get("footway")
    if footway == "crossing" or tags.get("path") == "crossing" or tags.get("cycleway") == "crossing":
        flags |= wf.FLAG_BIT["crossing"]
    if footway == "sidewalk":
        flags |= wf.FLAG_BIT["sidewalk"]
    if tags.get("covered", "no") not in NOT_NO:
        flags |= wf.FLAG_BIT["covered"]
    if tags.get("tunnel", "no") not in NOT_NO:
        flags |= wf.FLAG_BIT["tunnel"]
    if tags.get("indoor", "no") not in NOT_NO or base == "corridor":
        flags |= wf.FLAG_BIT["indoor"]
    if tags.get("bridge", "no") not in NOT_NO:
        flags |= wf.FLAG_BIT["bridge"]
    if tags.get("area") == "yes":
        flags |= wf.FLAG_BIT["area"]
    return KIND_INDEX[base] | flags, ""


@dataclass
class Way:
    id: int
    kind_flags: int
    refs: np.ndarray  # OSM node IDs
    xy: np.ndarray  # unrounded world units, shape (n, 2)


@dataclass
class Extract:
    ways: list[Way] = field(default_factory=list)
    names: dict[int, tuple[str, str]] = field(default_factory=dict)
    dropped: collections.Counter[str] = field(default_factory=collections.Counter)
    # Named ways near NYC that were dropped: (name, `highway`, reason).
    dropped_named: dict[int, tuple[str, str, str]] = field(default_factory=dict)
    boundary_lines: dict[int, list[tuple[str, shapely.LineString]]] = field(default_factory=dict)
    missing_locations: int = 0
    # Streets dropped because their sidewalks are mapped separately, kept to find intersections.
    separate_streets: list[Way] = field(default_factory=list)


def boundary_members(pbf: Path) -> dict[int, list[tuple[int, str]]]:
    """Each boundary relation's member ways, as (way ID, role)."""
    wanted = {NYC_RELATION, *BOROUGH_RELATIONS}
    members: dict[int, list[tuple[int, str]]] = {}
    fp = osmium.FileProcessor(str(pbf), osmium.osm.RELATION).with_filter(osmium.filter.IdFilter(wanted))
    for r in fp:
        members[r.id] = [(m.ref, m.role) for m in r.members if m.type == "w"]
    if set(members) != wanted:
        raise RuntimeError(f"missing boundary relations {wanted - set(members)}")
    return members


def read_extract(pbf: Path) -> Extract:
    members = boundary_members(pbf)
    way_roles: dict[int, list[tuple[int, str]]] = collections.defaultdict(list)
    for rel, ms in members.items():
        for way_id, role in ms:
            way_roles[way_id].append((rel, role))
    ext = Extract(boundary_lines={rel: [] for rel in members})
    lon0, lat0, lon1, lat1 = NYC_BBOX
    fp = (
        osmium.FileProcessor(str(pbf), osmium.osm.NODE | osmium.osm.WAY)
        .with_locations("flex_mem")
        .with_filter(osmium.filter.EntityFilter(osmium.osm.WAY))
    )
    for w in fp:
        roles = way_roles.get(w.id)
        if roles is None and "highway" not in w.tags:
            continue
        try:
            coords = np.array([(n.lon, n.lat) for n in w.nodes], dtype=np.float64)
        except osmium.InvalidLocationError:
            ext.missing_locations += 1
            continue
        if roles is not None:
            line = shapely.LineString(coords)
            for rel, role in roles:
                ext.boundary_lines[rel].append((role, line))
        if "highway" not in w.tags or len(coords) < 2:
            continue
        inside = (coords[:, 0] > lon0) & (coords[:, 0] < lon1) & (coords[:, 1] > lat0) & (coords[:, 1] < lat1)
        if not inside.any():
            continue
        tags = {t.k: t.v for t in w.tags}
        kind_flags, reason = classify(tags)
        if kind_flags < 0:
            ext.dropped[reason] += 1
            if "name" in tags:
                ext.dropped_named[w.id] = (tags["name"], tags["highway"], reason)
            if reason == SEPARATE_SIDEWALKS:
                x, y = tf.lonlat_to_units(coords[:, 0], coords[:, 1])
                refs = np.array([n.ref for n in w.nodes], dtype=np.int64)
                ext.separate_streets.append(Way(w.id, -1, refs, np.column_stack([x, y])))
            continue
        x, y = tf.lonlat_to_units(coords[:, 0], coords[:, 1])
        refs = np.array([n.ref for n in w.nodes], dtype=np.int64)
        ext.ways.append(Way(w.id, kind_flags, refs, np.column_stack([x, y])))
        ext.names[w.id] = (tags.get("name", ""), tags["highway"])
    return ext


def assemble(lines: list[tuple[str, shapely.LineString]]) -> shapely.Geometry:
    """A boundary relation's area from its member ways."""
    outer = shapely.polygonize([line for role, line in lines if role != "inner"])
    inner = shapely.polygonize([line for role, line in lines if role == "inner"])
    # Faces enclosed by outer rings, including any that polygonize forms between them,
    # so XOR-ing the faces gives the area inside an odd number of rings.
    area = shapely.Polygon()
    for face in shapely.get_parts(outer):
        area = shapely.symmetric_difference(area, face)
    for face in shapely.get_parts(inner):
        area = shapely.difference(area, face)
    return shapely.make_valid(area)


@dataclass
class Graph:
    # World-unit integer coordinates of every node, shape (n, 2), unique.
    nodes: np.ndarray
    # Per edge: end node indices, `kindFlags`, OSM way ID, interior vertices (world units).
    a: list[int]
    b: list[int]
    kind_flags: list[int]
    way_ids: list[int]
    interior: list[np.ndarray]
    nudged: int
    duplicates: int
    max_edge_m: float
    # OSM node ID -> node index, for the OSM nodes that are graph nodes.
    osm_index: dict[int, int] = field(default_factory=dict)


def meters_per_unit_at(y: np.ndarray) -> np.ndarray:
    _, lat = tf.units_to_lonlat(np.zeros_like(y), y)
    return tf.EARTH_CIRCUMFERENCE_M * np.cos(np.radians(lat)) / tf.WORLD_UNITS


def split_polyline(xy: np.ndarray, pieces: int) -> list[np.ndarray]:
    """Cut a polyline into `pieces` parts of equal length, each including its end points."""
    seg = np.hypot(*np.diff(xy, axis=0).T) * meters_per_unit_at((xy[1:, 1] + xy[:-1, 1]) / 2)
    cum = np.concatenate([[0.0], np.cumsum(seg)])
    total = cum[-1]
    out: list[np.ndarray] = []
    start = xy[:1]
    i = 0
    for j in range(1, pieces):
        d = total * j / pieces
        while cum[i + 1] < d:
            i += 1
        t = (d - cum[i]) / seg[i] if seg[i] > 0 else 0.0
        cut = xy[i] + t * (xy[i + 1] - xy[i])
        # Vertices strictly between the previous cut and this one.
        lo = int(np.searchsorted(cum, total * (j - 1) / pieces, side="right"))
        out.append(np.vstack([start, xy[lo : i + 1], cut[None, :]]))
        start = cut[None, :]
    lo = int(np.searchsorted(cum, total * (pieces - 1) / pieces, side="right"))
    out.append(np.vstack([start, xy[lo:]]))
    return out


def polyline_m(xy: np.ndarray) -> float:
    return float((np.hypot(*np.diff(xy, axis=0).T) * meters_per_unit_at((xy[1:, 1] + xy[:-1, 1]) / 2)).sum())


def build_graph(ways: list[Way], max_edge_m: float) -> Graph:
    all_refs = np.concatenate([w.refs for w in ways])
    ids, counts = np.unique(all_refs, return_counts=True)
    shared = set(ids[counts >= 2].tolist())

    node_xy: list[np.ndarray] = []
    osm_index: dict[int, int] = {}

    def osm_node(ref: int, xy: np.ndarray) -> int:
        i = osm_index.get(ref)
        if i is None:
            i = osm_index[ref] = len(node_xy)
            node_xy.append(xy)
        return i

    def new_node(xy: np.ndarray) -> int:
        node_xy.append(xy)
        return len(node_xy) - 1

    a_list: list[int] = []
    b_list: list[int] = []
    kf_list: list[int] = []
    way_list: list[int] = []
    poly_list: list[np.ndarray] = []
    seen: set[tuple[int, ...]] = set()
    duplicates = 0
    longest = 0.0

    for w in ways:
        refs = w.refs
        keep = np.concatenate([[True], refs[1:] != refs[:-1]])
        refs = refs[keep]
        xy = w.xy[keep]
        if len(refs) < 2:
            continue
        cut = [0]
        for i in range(1, len(refs) - 1):
            if int(refs[i]) in shared:
                cut.append(i)
        cut.append(len(refs) - 1)
        for s, e in zip(cut[:-1], cut[1:]):
            seq = tuple(refs[s : e + 1].tolist())
            key = seq if seq[0] <= seq[-1] else seq[::-1]
            if key in seen:
                duplicates += 1
                continue
            seen.add(key)
            piece = xy[s : e + 1]
            length = polyline_m(piece)
            pieces = max(1, math.ceil(length / max_edge_m))
            if seq[0] == seq[-1]:
                pieces = max(pieces, 2)  # never a loop from a node back to itself
            parts = split_polyline(piece, pieces) if pieces > 1 else [piece]
            prev = osm_node(seq[0], piece[0])
            for k, part in enumerate(parts):
                last = osm_node(seq[-1], piece[-1]) if k == len(parts) - 1 else new_node(part[-1])
                a_list.append(prev)
                b_list.append(last)
                kf_list.append(w.kind_flags)
                way_list.append(w.id)
                poly_list.append(part[1:-1])
                longest = max(longest, polyline_m(part))
                prev = last

    q = np.rint(np.array(node_xy)).astype(np.int64)
    # Coordinates are each node's identity across tiles, so make them unique:
    # move any node that rounds onto an earlier one by one unit (1.4 cm) east until it's free.
    taken: set[tuple[int, int]] = set()
    nudged = 0
    for i in range(len(q)):
        p = (int(q[i, 0]), int(q[i, 1]))
        while p in taken:
            p = (p[0] + 1, p[1])
            nudged += 1
        taken.add(p)
        q[i] = p
    return Graph(q, a_list, b_list, kf_list, way_list, poly_list, nudged, duplicates, longest, osm_index)


# How far a separately mapped sidewalk may be from a street's centerline
# for the street to count as doubled by it: about half the street's width plus a margin.
# Most NYC side streets are about 18 m (60 ft) wide between building lines,
# avenues about 30 m (100 ft), and boulevards up to about 50 m.
DOUBLED_RADIUS_M = {"residential": 15.0, "living_street": 15.0, "service": 15.0, "unclassified": 15.0, "road": 15.0}
DOUBLED_RADIUS_BUSY_M = 25.0
# Sidewalk and street directions must agree to within about 30 degrees.
PARALLEL_COS = 0.85
SAMPLE_FRACTIONS = (0.25, 0.5, 0.75)


class UnionFind:
    def __init__(self, n: int) -> None:
        self.parent = list(range(n))

    def find(self, i: int) -> int:
        root = i
        while self.parent[root] != root:
            root = self.parent[root]
        while self.parent[i] != root:
            self.parent[i], i = root, self.parent[i]
        return root

    def union(self, i: int, j: int) -> None:
        ri = self.find(i)
        rj = self.find(j)
        if ri != rj:
            self.parent[ri] = rj

    def labels(self) -> np.ndarray:
        return np.array([self.find(i) for i in range(len(self.parent))], dtype=np.int64)


def drop_doubled_streets(g: Graph) -> tuple[int, float, int]:
    """Drop street edges with a separately mapped sidewalk alongside on both sides.

    Many NYC streets have their sidewalks mapped as separate ways
    without the street being tagged `sidewalk=separate`.
    Walking down the centerline then duplicates the sidewalks next to it,
    with the shade of the middle of the road rather than of either sidewalk.
    So a street edge is dropped when, at each of 3 points along it,
    a footway, path, or pedestrian way that isn't a crossing runs roughly parallel to it
    within the radius both on its left and on its right,
    unless dropping it would disconnect its ends.
    Returns the number of edges dropped, their total length in meters,
    and the number kept only to preserve connectivity.
    """
    kinds = np.array(g.kind_flags, dtype=np.int64)
    base = kinds & ((1 << wf.KIND_BITS) - 1)
    walk_kinds = [KIND_INDEX[k] for k in ("footway", "path", "pedestrian")]
    side_idx = np.flatnonzero(np.isin(base, walk_kinds) & (kinds & (wf.FLAG_BIT["crossing"] | wf.FLAG_BIT["street"]) == 0))
    street_idx = np.flatnonzero(kinds & wf.FLAG_BIT["street"])
    if len(street_idx) == 0 or len(side_idx) == 0:
        return 0, 0.0, 0

    def line(i: int) -> np.ndarray:
        return np.vstack([g.nodes[g.a[i]], g.interior[i], g.nodes[g.b[i]]]).astype(np.float64)

    def unit(v: np.ndarray) -> np.ndarray:
        return v / np.maximum(np.hypot(v[:, 0], v[:, 1]), 1e-9)[:, None]

    side_lines = [line(i) for i in side_idx.tolist()]
    side_geoms = np.array([shapely.LineString(s) for s in side_lines])
    side_dir = unit(np.array([s[-1] - s[0] for s in side_lines]))
    tree = shapely.STRtree(side_geoms)
    unit_m = tf.meters_per_unit(40.7)

    street_geoms = np.array([shapely.LineString(line(i)) for i in street_idx.tolist()])
    lengths = shapely.length(street_geoms)
    fractions = np.array(SAMPLE_FRACTIONS)
    geoms_rep = np.repeat(street_geoms, len(fractions))
    at = np.repeat(lengths, len(fractions)) * np.tile(fractions, len(street_idx))
    len_rep = np.repeat(lengths, len(fractions))
    # The street's direction at each sample, over 2 m around it (in world units).
    half = 1.0 / unit_m
    c0 = shapely.get_coordinates(shapely.line_interpolate_point(geoms_rep, np.maximum(0.0, at - half)))
    c1 = shapely.get_coordinates(shapely.line_interpolate_point(geoms_rep, np.minimum(len_rep, at + half)))
    pts = shapely.get_coordinates(shapely.line_interpolate_point(geoms_rep, at))
    dirs = unit(c1 - c0)
    names = [wf.KINDS[int(k)] for k in base[street_idx].tolist()]
    radius = np.repeat([DOUBLED_RADIUS_M.get(n, DOUBLED_RADIUS_BUSY_M) / unit_m for n in names], len(fractions))

    points = shapely.points(pts)
    sample_i, side_j = tree.query(points, predicate="dwithin", distance=radius)
    parallel = np.abs((dirs[sample_i] * side_dir[side_j]).sum(axis=1)) >= PARALLEL_COS
    sample_i = sample_i[parallel]
    side_j = side_j[parallel]
    nearest = shapely.get_coordinates(
        shapely.line_interpolate_point(side_geoms[side_j], shapely.line_locate_point(side_geoms[side_j], points[sample_i]))
    )
    off = nearest - pts[sample_i]
    cross = dirs[sample_i, 0] * off[:, 1] - dirs[sample_i, 1] * off[:, 0]
    left = np.zeros(len(pts), dtype=bool)
    right = np.zeros(len(pts), dtype=bool)
    left[sample_i[cross < 0]] = True
    right[sample_i[cross > 0]] = True
    both = (left & right).reshape(len(street_idx), len(fractions)).all(axis=1)
    candidates = street_idx[both].tolist()
    edge_m = dict(zip(street_idx.tolist(), (lengths * unit_m).tolist()))

    # Keep just enough candidates that dropping the rest never disconnects
    # two nodes that have any other edge, where the sidewalks beside a street don't join up
    # (a missing crossing, say).
    # The pieces left by removing every candidate are joined by a spanning forest of candidates,
    # then branches leading only to nodes that had nothing but candidate edges
    # (street intersections between doubled streets) are pruned away.
    candidate_array = np.array(candidates, dtype=np.int64)
    is_candidate = np.zeros(len(g.a), dtype=bool)
    is_candidate[candidate_array] = True
    pieces = UnionFind(len(g.nodes))
    real = np.zeros(len(g.nodes), dtype=bool)  # by node: has an edge that isn't a candidate
    for i in np.flatnonzero(~is_candidate).tolist():
        pieces.union(g.a[i], g.b[i])
        real[g.a[i]] = real[g.b[i]] = True
    real_piece = {pieces.find(n) for n in np.flatnonzero(real).tolist()}
    forest = UnionFind(len(g.nodes))
    tree: dict[int, tuple[int, int]] = {}  # candidate edge -> the pieces it joins
    touching: dict[int, set[int]] = collections.defaultdict(set)
    for i in candidate_array.tolist():
        pa = pieces.find(g.a[i])
        pb = pieces.find(g.b[i])
        if forest.find(pa) != forest.find(pb):
            forest.union(pa, pb)
            tree[i] = (pa, pb)
            touching[pa].add(i)
            touching[pb].add(i)
    leaves = [p for p, es in touching.items() if len(es) == 1 and p not in real_piece]
    while leaves:
        p = leaves.pop()
        if len(touching[p]) != 1:
            continue
        (i,) = touching[p]
        pa, pb = tree.pop(i)
        touching[pa].discard(i)
        touching[pb].discard(i)
        other = pb if pa == p else pa
        if len(touching[other]) == 1 and other not in real_piece:
            leaves.append(other)
    drop = {i for i in candidates if i not in tree}
    keep = [i for i in range(len(g.a)) if i not in drop]
    g.a = [g.a[i] for i in keep]
    g.b = [g.b[i] for i in keep]
    g.kind_flags = [g.kind_flags[i] for i in keep]
    g.way_ids = [g.way_ids[i] for i in keep]
    g.interior = [g.interior[i] for i in keep]
    return len(drop), sum(edge_m[i] for i in drop), len(candidates) - len(drop)


def street_degree(g: Graph) -> np.ndarray:
    """Each node's number of street edges."""
    kinds = np.array(g.kind_flags, dtype=np.int64)
    street = np.flatnonzero(kinds & wf.FLAG_BIT["street"])
    degree = np.zeros(len(g.nodes), dtype=np.int64)
    np.add.at(degree, np.array(g.a, dtype=np.int64)[street], 1)
    np.add.at(degree, np.array(g.b, dtype=np.int64)[street], 1)
    return degree


def dropped_intersections(g: Graph, degree_before: np.ndarray, streets: list[Way], separate: list[Way]) -> np.ndarray:
    """Street intersections that lost a street, as world-unit points, shape (n, 2).

    An intersection is an OSM node where 3 or more street arms meet
    (a street through it counts 2, one ending at it 1),
    counting both the streets in the graph (`streets`)
    and those dropped by tag because their sidewalks are mapped separately (`separate`).
    It lost a street when one of those is a dropped-by-tag street
    or `drop_doubled_streets` dropped one of its edges there,
    which `degree_before`, the nodes' `street_degree` before that step, tells.
    """
    degree_after = street_degree(g)
    arms: collections.Counter[int] = collections.Counter()
    lost: collections.Counter[int] = collections.Counter()
    where: dict[int, np.ndarray] = {}
    for ways, dropped in ((streets, False), (separate, True)):
        for w in ways:
            keep = np.concatenate([[True], w.refs[1:] != w.refs[:-1]])
            refs = w.refs[keep].tolist()
            xy = w.xy[keep]
            for k, ref in enumerate(refs):
                n = 1 if k in (0, len(refs) - 1) else 2
                arms[ref] += n
                if dropped:
                    lost[ref] += n
                where.setdefault(ref, xy[k])
    points: list[np.ndarray] = []
    for ref, n in arms.items():
        if n < 3:
            continue
        i = g.osm_index.get(ref)
        if lost[ref] > 0 or (i is not None and degree_after[i] < degree_before[i]):
            points.append(g.nodes[i].astype(np.float64) if i is not None else where[ref])
    return np.array(points, dtype=np.float64).reshape(-1, 2)


# Corner links: where a street was dropped, the sidewalks on either side of it
# join up only through mapped crossings, and NYC's OpenStreetMap misses many,
# while every corner is a legal crosswalk.
# So near each such intersection, sidewalk points that the graph joins only by a long way round
# get a straight link, flagged `crossing`.
# Sidewalks (or a kept street) within this distance of the intersection count;
# a sidewalk is within about 7 m of a side street's centerline and 15 m of an avenue's.
CORNER_RADIUS_M = 20.0
# A point this close to an edge's end node uses the node, rather than splitting the edge.
CORNER_SNAP_M = 3.0
# Two points are linked when the graph's walk between them is longer than this many times
# the straight line, plus the slack.
# Where every crosswalk is mapped, the walk between two corners is at most about 1.5 times
# the straight line (two crosswalks to the corner diagonally opposite), plus a few meters
# to crosswalks set back from the corner, so this links nothing there.
# A crosswalk missing on one side of a T intersection's stem (97th Street at 91st Avenue)
# is a 16 m gap walked as 65 m to 70 m by way of the other side,
# which 3 times plus 30 m would miss.
CORNER_STRETCH = 2.0
CORNER_SLACK_M = 20.0
# Split points on one edge closer than this share a node.
CORNER_MERGE_M = 1.0
# The `way_ids` entry of a corner link, which isn't an OSM way.
CORNER_LINK_WAY = 0
CORNER_LINK_FLAGS = KIND_INDEX["footway"] | wf.FLAG_BIT["crossing"]


@dataclass
class CornerStats:
    intersections: int = 0
    links: int = 0
    links_m: float = 0.0
    split_edges: int = 0
    rejected_crossing: int = 0


@dataclass
class Corner:
    """A candidate end of a corner link: a node, or the `k`th split point on an edge."""

    node: int  # -1 for a point on an edge
    edge: int  # -1 for a node
    k: int
    xy: np.ndarray
    on_path: bool  # on a footway, path, or pedestrian way rather than only a street


def edge_geometry(g: Graph) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Each edge's geometry (world units), meters per unit, and length in meters."""
    counts = np.array([len(p) + 2 for p in g.interior], dtype=np.int64)
    coords = np.concatenate(
        [np.vstack([g.nodes[a], p, g.nodes[b]]) for a, b, p in zip(g.a, g.b, g.interior)]
    ).astype(np.float64)
    geoms = shapely.linestrings(coords, indices=np.repeat(np.arange(len(counts)), counts))
    a = np.array(g.a, dtype=np.int64)
    b = np.array(g.b, dtype=np.int64)
    scale = meters_per_unit_at((g.nodes[a, 1] + g.nodes[b, 1]) / 2.0)
    return geoms, scale, shapely.length(geoms) * scale


def add_corner_links(g: Graph, centers: np.ndarray, max_edge_m: float = math.inf) -> CornerStats:
    """Link sidewalks around each of `centers` that the graph joins only by a long way round.

    Near each intersection (within `CORNER_RADIUS_M`),
    the closest point of every ground-level footway, path, pedestrian way, or kept street
    (not a crossing, steps, or anything on a bridge, in a tunnel, or indoors) is a candidate,
    snapped to the edge's end node when within `CORNER_SNAP_M` of it.
    Pairs of candidates are taken shortest first,
    and a pair is linked by a straight `footway` edge flagged `crossing`
    when the graph's shortest walk between them, with the links added so far,
    is longer than `CORNER_STRETCH` times the straight line plus `CORNER_SLACK_M`,
    and the link crosses no footway, path, or other non-street way other than a crossing
    (which would mean it cuts through a block or behind another sidewalk).
    At least one end must be on a path rather than a street:
    a link between two streets' centerlines would put back the dropped street.
    Taking pairs shortest first links each sidewalk to the one across the street
    rather than to the one diagonally opposite.
    Edges with a link in their middle are split there.
    A link longer than `max_edge_m` is skipped, so no edge exceeds it.
    """
    stats = CornerStats(intersections=len(centers))
    if len(centers) == 0 or len(g.a) == 0:
        return stats
    kinds = np.array(g.kind_flags, dtype=np.int64)
    base = kinds & ((1 << wf.KIND_BITS) - 1)
    elevated = wf.FLAG_BIT["bridge"] | wf.FLAG_BIT["tunnel"] | wf.FLAG_BIT["indoor"]
    ground = kinds & elevated == 0
    street = kinds & wf.FLAG_BIT["street"] != 0
    walk = np.isin(base, [KIND_INDEX[k] for k in ("footway", "path", "pedestrian")])
    host_idx = np.flatnonzero(ground & ((walk & (kinds & wf.FLAG_BIT["crossing"] == 0)) | street))
    barrier_idx = np.flatnonzero(ground & ~street & (kinds & wf.FLAG_BIT["crossing"] == 0))
    geoms, scale, length_m = edge_geometry(g)
    host_tree = shapely.STRtree(geoms[host_idx])
    barrier_tree = shapely.STRtree(geoms[barrier_idx])

    n_nodes = len(g.nodes)
    adjacency: list[list[tuple[int, float]]] = [[] for _ in range(n_nodes)]
    for a, b, m in zip(g.a, g.b, length_m.tolist()):
        adjacency[a].append((b, m))
        adjacency[b].append((a, m))

    def walk_from(seeds: dict[int, float], cutoff: float) -> dict[int, float]:
        dist: dict[int, float] = {}
        heap = [(d, n) for n, d in seeds.items()]
        heapq.heapify(heap)
        while heap:
            d, n = heapq.heappop(heap)
            if n in dist or d > cutoff:
                continue
            dist[n] = d
            for m, w in adjacency[n]:
                if m not in dist and d + w <= cutoff:
                    heapq.heappush(heap, (d + w, m))
        return dist

    # A candidate is a node (`edge` -1) or a point on an edge, `t` units along it.
    # Points on an edge are shared between intersections when within `CORNER_MERGE_M`.
    splits: dict[int, list[float]] = collections.defaultdict(list)
    point_node: dict[tuple[int, int], int] = {}  # (edge, split index) -> node, once linked
    linked: dict[int, list[int]] = collections.defaultdict(list)  # edge -> split indexes with a node
    new_xy: list[np.ndarray] = []
    links: dict[tuple[int, int], float] = {}

    def node_of(edge: int, k: int, xy: np.ndarray) -> int:
        key = (edge, k)
        n = point_node.get(key)
        if n is None:
            n = point_node[key] = n_nodes + len(new_xy)
            linked[edge].append(k)
            new_xy.append(xy)
            adjacency.append([])
            t_m = splits[edge][k] * scale[edge]
            for end, w in ((g.a[edge], t_m), (g.b[edge], float(length_m[edge]) - t_m)):
                adjacency[n].append((end, w))
                adjacency[end].append((n, w))
        return n

    center_scale = meters_per_unit_at(centers[:, 1])
    center_pts = shapely.points(centers)
    ci, hj = host_tree.query(center_pts, predicate="dwithin", distance=CORNER_RADIUS_M / center_scale)
    order = np.argsort(ci, kind="stable")
    ci = ci[order]
    edges_near = host_idx[hj[order]]
    bounds = np.flatnonzero(np.diff(ci)) + 1
    for group_c, group_e in zip(np.split(ci, bounds), np.split(edges_near, bounds)):
        if len(group_c) < 2:
            continue
        c = int(group_c[0])
        ts = shapely.line_locate_point(geoms[group_e], center_pts[c])
        by_key: dict[tuple[int, int, int], Corner] = {}
        for e, t in zip(group_e.tolist(), ts.tolist()):
            t_m = t * scale[e]
            if t_m < CORNER_SNAP_M or float(length_m[e]) - t_m < CORNER_SNAP_M:
                node = g.a[e] if t_m < CORNER_SNAP_M else g.b[e]
                cand = Corner(node, -1, -1, g.nodes[node].astype(np.float64), False)
            else:
                points = splits[e]
                k = next((k for k, s in enumerate(points) if abs(s - t) * scale[e] < CORNER_MERGE_M), -1)
                if k < 0:
                    k = len(points)
                    points.append(t)
                xy = shapely.get_coordinates(shapely.line_interpolate_point(geoms[e], points[k]))[0]
                cand = Corner(-1, e, k, xy, False)
            cand = by_key.setdefault((cand.node, cand.edge, cand.k), cand)
            cand.on_path |= not street[e]
        cands = list(by_key.values())
        if len(cands) < 2:
            continue
        xy = np.array([cand.xy for cand in cands])
        straight = np.hypot(*(xy[:, None, :] - xy[None, :, :]).transpose(2, 0, 1)) * center_scale[c]
        cutoff = CORNER_STRETCH * float(straight.max()) + CORNER_SLACK_M

        def seeds(cand: Corner) -> dict[int, float]:
            node, e, k = cand.node, cand.edge, cand.k
            if node >= 0:
                return {node: 0.0}
            t_m = splits[e][k] * scale[e]
            out = {g.a[e]: t_m, g.b[e]: float(length_m[e]) - t_m}
            # Every split node already on the edge, so two points on it are |t - t'| apart.
            for k2 in linked[e]:
                out[point_node[(e, k2)]] = abs(splits[e][k2] - splits[e][k]) * scale[e]
            return out

        def graph_m(dist: dict[int, float], cand: Corner) -> float:
            return min((dist.get(n, math.inf) + d for n, d in seeds(cand).items()), default=math.inf)

        reached = [walk_from(seeds(cand), cutoff) for cand in cands]
        within = np.array([[graph_m(reached[i], cands[j]) for j in range(len(cands))] for i in range(len(cands))])
        for i, cand_i in enumerate(cands):
            for j, cand_j in enumerate(cands):
                if cand_i.edge >= 0 and cand_i.edge == cand_j.edge:
                    within[i, j] = min(within[i, j], abs(splits[cand_i.edge][cand_i.k] - splits[cand_j.edge][cand_j.k]) * scale[cand_i.edge])
        pairs = sorted((float(straight[i, j]), i, j) for i in range(len(cands)) for j in range(i + 1, len(cands)))
        for d, i, j in pairs:
            if d <= 0.0 or within[i, j] <= CORNER_STRETCH * d + CORNER_SLACK_M:
                continue
            if not (cands[i].on_path or cands[j].on_path):
                continue  # two streets' centerlines: the dropped street's job, not a crossing's
            if d > max_edge_m:
                continue
            segment = shapely.LineString([xy[i], xy[j]])
            hosts = {cands[i].edge, cands[j].edge}
            crossed = [int(barrier_idx[k]) for k in barrier_tree.query(segment, predicate="crosses").tolist()]
            if any(e not in hosts for e in crossed):
                stats.rejected_crossing += 1
                continue
            ends = [cand.node if cand.node >= 0 else node_of(cand.edge, cand.k, cand.xy) for cand in (cands[i], cands[j])]
            pair = (min(ends), max(ends))
            if pair not in links:
                links[pair] = d
                adjacency[ends[0]].append((ends[1], d))
                adjacency[ends[1]].append((ends[0], d))
            within = np.minimum(within, np.minimum(within[:, [i]] + d + within[[j], :], within[:, [j]] + d + within[[i], :]))

    if not links:
        return stats
    # Give the new nodes unique coordinates, as `build_graph` does.
    taken = {(int(x), int(y)) for x, y in g.nodes.tolist()}
    added = np.rint(np.array(new_xy, dtype=np.float64)).astype(np.int64).reshape(-1, 2)
    for i in range(len(added)):
        p = (int(added[i, 0]), int(added[i, 1]))
        while p in taken:
            p = (p[0] + 1, p[1])
            g.nudged += 1
        taken.add(p)
        added[i] = p
    g.nodes = np.vstack([g.nodes, added])
    by_edge: dict[int, list[tuple[float, int]]] = collections.defaultdict(list)
    for (e, k), n in point_node.items():
        by_edge[e].append((splits[e][k], n))
    for e, cuts in by_edge.items():
        cuts.sort()
        line = geoms[e]
        total = float(shapely.length(line))
        stops = [(0.0, g.a[e]), *cuts, (total, g.b[e])]
        for (t0, n0), (t1, n1) in zip(stops[:-1], stops[1:]):
            piece = shapely.get_coordinates(shapely.ops.substring(line, t0, t1))
            g.a.append(n0)
            g.b.append(n1)
            g.kind_flags.append(g.kind_flags[e])
            g.way_ids.append(g.way_ids[e])
            g.interior.append(piece[1:-1])
    gone = set(by_edge)
    keep = [i for i in range(len(g.a)) if i not in gone]
    g.a = [g.a[i] for i in keep]
    g.b = [g.b[i] for i in keep]
    g.kind_flags = [g.kind_flags[i] for i in keep]
    g.way_ids = [g.way_ids[i] for i in keep]
    g.interior = [g.interior[i] for i in keep]
    for (n0, n1), d in links.items():
        g.a.append(n0)
        g.b.append(n1)
        g.kind_flags.append(CORNER_LINK_FLAGS)
        g.way_ids.append(CORNER_LINK_WAY)
        g.interior.append(np.zeros((0, 2), dtype=np.float64))
    stats.links = len(links)
    stats.links_m = sum(links.values())
    g.max_edge_m = max([g.max_edge_m, *links.values()])
    stats.split_edges = len(by_edge)
    return stats


def morton(x: int, y: int) -> int:
    key = 0
    for bit in range(17):
        key |= ((x >> bit) & 1) << (2 * bit) | ((y >> bit) & 1) << (2 * bit + 1)
    return key


def tile_center_lat(tx: int, ty: int) -> float:
    _, lat = tf.units_to_lonlat(np.array([(tx + 0.5) * tf.TILE_UNITS]), np.array([(ty + 0.5) * tf.TILE_UNITS]))
    return float(lat[0])


def quantize_interior(interior: np.ndarray, start: np.ndarray, end: np.ndarray) -> np.ndarray:
    """Round interior vertices, dropping any that repeat the previous vertex or the end node."""
    q = np.rint(interior).astype(np.int64).reshape(-1, 2)
    out: list[np.ndarray] = []
    prev = start
    for v in q:
        if not np.array_equal(v, prev):
            out.append(v)
            prev = v
    if out and np.array_equal(out[-1], end):
        out.pop()
    return np.array(out, dtype=np.int64).reshape(-1, 2)


def file_hash(paths: list[Path]) -> str:
    h = hashlib.sha256()
    for p in paths:
        h.update(p.name.encode() + b"\0" + p.read_bytes() + b"\0")
    return h.hexdigest()


def input_md5(pbf: Path) -> str:
    """The extract's MD5, from the `.md5` file `walk_download.py` keeps, or hashed if it's missing."""
    cached = pbf.with_name(pbf.name + ".md5")
    if cached.exists():
        return cached.read_text().split()[0]
    h = hashlib.md5()
    with pbf.open("rb") as f:
        while chunk := f.read(1 << 24):
            h.update(chunk)
    return h.hexdigest()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pbf", type=Path, help="the `.osm.pbf` extract")
    parser.add_argument("out_dir", type=Path, help="directory for tiles and `manifest.json`")
    parser.add_argument("debug_dir", type=Path, help="directory for files only `walk_check.py` uses")
    parser.add_argument("--max-edge-m", type=float, default=50.0)
    parser.add_argument("--force", action="store_true", help="rebuild even if nothing changed")
    args = parser.parse_args()

    here = Path(__file__).resolve().parent
    source_file = args.pbf.with_name("source.json")
    source = json.loads(source_file.read_text()) if source_file.exists() else {}
    stamp = {
        "inputMd5": input_md5(args.pbf),
        "scriptsSha256": file_hash([here / "walk_build.py", here / "walkformat.py", here / "tileformat.py"]),
        "maxEdgeM": args.max_edge_m,
    }
    stamp_file = args.debug_dir / "build-stamp.json"
    if (
        not args.force
        and stamp_file.exists()
        and json.loads(stamp_file.read_text()) == stamp
        and (args.out_dir / "manifest.json").exists()
    ):
        print(f"tiles in {args.out_dir} are up to date ({stamp_file}), skipping build")
        return

    t0 = time.time()
    ext = read_extract(args.pbf)
    print(f"read {len(ext.ways)} walkable ways near NYC in {time.time() - t0:.0f} s", flush=True)

    nyc = assemble(ext.boundary_lines[NYC_RELATION])
    boroughs = {name: assemble(ext.boundary_lines[rel]) for rel, name in BOROUGH_RELATIONS.items()}
    shapely.prepare(nyc)
    kept: list[Way] = []
    outside = 0
    for w in ext.ways:
        lon, lat = tf.units_to_lonlat(w.xy[:, 0], w.xy[:, 1])
        if shapely.contains_xy(nyc, lon, lat).any():
            kept.append(w)
        else:
            outside += 1
    print(f"{len(kept)} ways inside NYC, {outside} outside", flush=True)

    g = build_graph(kept, args.max_edge_m)
    print(f"graph: {len(g.nodes)} nodes, {len(g.a)} edges, {g.nudged} nudges", flush=True)
    edges_before = len(g.a)
    degree_before = street_degree(g)
    doubled, doubled_m, doubled_kept = drop_doubled_streets(g)
    print(
        f"dropped {doubled} street edges ({doubled_m / 1000:.0f} km) doubled by sidewalks, "
        f"kept {doubled_kept} to stay connected",
        flush=True,
    )
    streets = [w for w in kept if w.kind_flags & wf.FLAG_BIT["street"]]
    centers = dropped_intersections(g, degree_before, streets, ext.separate_streets)
    corners = add_corner_links(g, centers, args.max_edge_m)
    print(
        f"added {corners.links} corner links ({corners.links_m / 1000:.1f} km) at {corners.intersections} intersections "
        f"that lost a street, splitting {corners.split_edges} edges; "
        f"{corners.rejected_crossing} rejected for crossing a path",
        flush=True,
    )
    node_count = len(set(g.a) | set(g.b))

    # Tile of each edge: the tile holding the midpoint of its end nodes.
    a = np.array(g.a, dtype=np.int64)
    b = np.array(g.b, dtype=np.int64)
    mid = (g.nodes[a] + g.nodes[b]) // 2
    tiles_of = mid // tf.TILE_UNITS
    by_tile: dict[tuple[int, int], list[int]] = collections.defaultdict(list)
    for i, (tx, ty) in enumerate(tiles_of.tolist()):
        by_tile[(tx, ty)].append(i)

    # Start from an empty tile tree, so no tile from an earlier build is left behind.
    shutil.rmtree(args.out_dir / str(tf.TILE_ZOOM), ignore_errors=True)
    args.out_dir.mkdir(parents=True, exist_ok=True)
    manifest_tiles: list[dict[str, int]] = []
    edge_ways: dict[str, list[int]] = {}
    max_overhang_m = 0.0
    total_vertices = 0
    tile_nodes_total = 0
    for tx, ty in sorted(by_tile):
        edges = by_tile[(tx, ty)]
        origin = np.array([tx * tf.TILE_UNITS, ty * tf.TILE_UNITS], dtype=np.int64)
        used = sorted({int(a[i]) for i in edges} | {int(b[i]) for i in edges})
        local_nodes = g.nodes[used] - origin
        order = sorted(range(len(used)), key=lambda k: morton(int(local_nodes[k, 0]), int(local_nodes[k, 1])))
        local_index = {used[k]: rank for rank, k in enumerate(order)}
        nodes = local_nodes[order]
        out_edges: list[tuple[wf.Edge, int]] = []
        for i in edges:
            la = local_index[int(a[i])]
            lb = local_index[int(b[i])]
            interior = g.interior[i]
            if la > lb:
                la, lb = lb, la
                interior = interior[::-1]
            q = quantize_interior(interior - origin, nodes[la], nodes[lb])
            out_edges.append((wf.Edge(la, lb, g.kind_flags[i], q), g.way_ids[i]))
        out_edges.sort(key=lambda e: (e[0].a, e[0].b))
        tile = wf.WalkTile(tf.TILE_ZOOM, tx, ty, nodes, [e for e, _ in out_edges])
        data = wf.encode_tile(tile)
        path = args.out_dir / str(tf.TILE_ZOOM) / str(tx) / f"{ty}.bin"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        edge_ways[f"{tx}/{ty}"] = [w for _, w in out_edges]

        verts = np.vstack([nodes] + [e.interior for e in tile.edges])
        lo = verts.min(axis=0)
        hi = verts.max(axis=0)
        over_units = max(0, int(-lo.min()), int(hi.max()) - tf.TILE_UNITS)
        max_overhang_m = max(max_overhang_m, over_units * tf.meters_per_unit(tile_center_lat(tx, ty)))
        total_vertices += len(verts)
        tile_nodes_total += len(nodes)
        manifest_tiles.append(
            {
                "x": tx,
                "y": ty,
                "nodes": len(nodes),
                "edges": len(tile.edges),
                "bytes": len(data),
                "minX": int(lo[0]),
                "minY": int(lo[1]),
                "maxX": int(hi[0]),
                "maxY": int(hi[1]),
            }
        )

    manifest = {
        "format": "SLW1",
        "tileZoom": tf.TILE_ZOOM,
        "coordZoom": tf.COORD_ZOOM,
        "source": {
            "data": "OpenStreetMap",
            "extract": source.get("url", str(args.pbf)),
            "osmTimestamp": source.get("osmTimestamp", ""),
            "license": "ODbL-1.0",
            "attribution": "© OpenStreetMap contributors",
            "copyright": "https://www.openstreetmap.org/copyright",
            "built": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        },
        "kinds": wf.KINDS,
        "kindBits": wf.KIND_BITS,
        "flags": wf.FLAGS,
        "maxEdgeM": args.max_edge_m,
        "nodes": node_count,
        "edges": len(g.a),
        "maxOverhangM": math.ceil(max_overhang_m),
        "tiles": manifest_tiles,
    }
    (args.out_dir / "manifest.json").write_text(json.dumps(manifest, separators=(",", ":"), ensure_ascii=False) + "\n")

    args.debug_dir.mkdir(parents=True, exist_ok=True)
    (args.debug_dir / "edge_ways.json").write_text(json.dumps(edge_ways))
    names = {str(w.id): ext.names[w.id] for w in kept}
    names[str(CORNER_LINK_WAY)] = ("", "corner link")
    (args.debug_dir / "ways.json").write_text(json.dumps(names, ensure_ascii=False))
    dropped = {str(k): v for k, v in ext.dropped_named.items()}
    (args.debug_dir / "dropped.json").write_text(json.dumps(dropped, ensure_ascii=False))
    (args.debug_dir / "boroughs.json").write_text(
        json.dumps({name: shapely.to_wkt(geom, rounding_precision=7) for name, geom in boroughs.items()})
    )
    kinds = collections.Counter(wf.KINDS[k & ((1 << wf.KIND_BITS) - 1)] for k in g.kind_flags)
    flags = {name: sum(1 for k in g.kind_flags if k & bit) for name, bit in wf.FLAG_BIT.items()}
    stats = {
        "waysNearNyc": len(ext.ways),
        "waysInsideNyc": len(kept),
        "waysOutsideNyc": outside,
        "waysDropped": dict(ext.dropped.most_common()),
        "missingLocations": ext.missing_locations,
        "nodes": node_count,
        "edges": len(g.a),
        "edgesBeforeDoubledStreets": edges_before,
        "doubledStreetEdgesDropped": doubled,
        "doubledStreetKmDropped": round(doubled_m / 1000, 1),
        "doubledStreetEdgesKeptForConnectivity": doubled_kept,
        "cornerIntersections": corners.intersections,
        "cornerLinks": corners.links,
        "cornerLinkKm": round(corners.links_m / 1000, 1),
        "cornerLinkSplitEdges": corners.split_edges,
        "cornerLinksRejectedForCrossing": corners.rejected_crossing,
        "tileNodeEntries": tile_nodes_total,
        # Node entries (counting a node once per tile it's in) plus interior vertices.
        "storedPoints": total_vertices,
        "duplicateSegments": g.duplicates,
        "nudgedNodes": g.nudged,
        "longestEdgeM": round(g.max_edge_m, 2),
        "edgeKinds": dict(kinds.most_common()),
        "edgeFlags": flags,
        "tiles": len(manifest_tiles),
        "maxOverhangM": round(max_overhang_m, 1),
        "seconds": round(time.time() - t0),
    }
    (args.debug_dir / "stats.json").write_text(json.dumps(stats, indent=2) + "\n")
    stamp_file.write_text(json.dumps(stamp, indent=2) + "\n")
    print(json.dumps(stats, indent=2))


if __name__ == "__main__":
    main()
