"""Decode every `SLW1` tile, stitch them into one graph, and sanity-check it.

Checks each tile against `manifest.json` and the format's rules,
stitches tiles by node coordinates as the app will,
reports connected components overall and per borough,
lists the ways that cross between boroughs,
and spot-checks known places: a walk over the Brooklyn Bridge promenade,
and that FDR Drive is not in the graph.
"""

import argparse
import collections
import heapq
import json
import math
from pathlib import Path

import numpy as np
import shapely

import tileformat as tf
import walkformat as wf
from walk_build import UnionFind

KIND_MASK = (1 << wf.KIND_BITS) - 1


def component_sizes(labels: np.ndarray) -> list[int]:
    _, counts = np.unique(labels, return_counts=True)
    return sorted(counts.tolist(), reverse=True)


def polyline_m(xy: np.ndarray) -> float:
    _, lat = tf.units_to_lonlat(np.zeros(len(xy) - 1), (xy[1:, 1] + xy[:-1, 1]) / 2.0)
    scale = tf.EARTH_CIRCUMFERENCE_M * np.cos(np.radians(lat)) / tf.WORLD_UNITS
    return float((np.hypot(*np.diff(xy.astype(np.float64), axis=0).T) * scale).sum())


def nearest_node(nodes: np.ndarray, lon: float, lat: float) -> int:
    x, y = tf.lonlat_to_units(np.array([lon]), np.array([lat]))
    d = np.hypot(nodes[:, 0] - x[0], nodes[:, 1] - y[0])
    return int(np.argmin(d))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out_dir", type=Path)
    parser.add_argument("debug_dir", type=Path)
    args = parser.parse_args()
    manifest = json.loads((args.out_dir / "manifest.json").read_text())
    edge_ways: dict[str, list[int]] = json.loads((args.debug_dir / "edge_ways.json").read_text())
    ways: dict[str, list[str]] = json.loads((args.debug_dir / "ways.json").read_text())
    dropped: dict[str, list[str]] = json.loads((args.debug_dir / "dropped.json").read_text())
    boroughs = {k: shapely.from_wkt(v) for k, v in json.loads((args.debug_dir / "boroughs.json").read_text()).items()}
    max_edge_m = manifest["maxEdgeM"]

    # Decode, check, and stitch by global coordinates.
    node_id: dict[tuple[int, int], int] = {}
    coords: list[tuple[int, int]] = []
    ea: list[int] = []
    eb: list[int] = []
    ekf: list[int] = []
    elen: list[float] = []
    eway: list[int] = []
    per_tile_components = 0
    problems: list[str] = []
    longest = 0.0
    for entry in manifest["tiles"]:
        tx, ty = entry["x"], entry["y"]
        data = (args.out_dir / "15" / str(tx) / f"{ty}.bin").read_bytes()
        tile = wf.decode_tile(data)
        key = f"{tx}/{ty}"
        if (tile.z, tile.x, tile.y) != (15, tx, ty):
            problems.append(f"{key}: header {(tile.z, tile.x, tile.y)}")
        if len(data) != entry["bytes"] or len(tile.nodes) != entry["nodes"] or len(tile.edges) != entry["edges"]:
            problems.append(f"{key}: counts differ from the manifest")
        if len(edge_ways[key]) != len(tile.edges):
            problems.append(f"{key}: edge_ways length")
        verts = np.vstack([tile.nodes] + [e.interior for e in tile.edges])
        if (verts.min(axis=0).tolist(), verts.max(axis=0).tolist()) != (
            [entry["minX"], entry["minY"]],
            [entry["maxX"], entry["maxY"]],
        ):
            problems.append(f"{key}: bounds differ from the manifest")
        if len({tuple(p) for p in tile.nodes.tolist()}) != len(tile.nodes):
            problems.append(f"{key}: repeated node coordinates")
        origin = np.array([tx * tf.TILE_UNITS, ty * tf.TILE_UNITS], dtype=np.int64)
        world = tile.nodes + origin
        ids = []
        for p in world.tolist():
            t = (p[0], p[1])
            i = node_id.get(t)
            if i is None:
                i = node_id[t] = len(coords)
                coords.append(t)
            ids.append(i)
        local = UnionFind(len(tile.nodes))
        used = np.zeros(len(tile.nodes), dtype=bool)
        for e, way in zip(tile.edges, edge_ways[key]):
            local.union(e.a, e.b)
            used[e.a] = used[e.b] = True
            mid = (world[e.a] + world[e.b]) // 2 // tf.TILE_UNITS
            if (int(mid[0]), int(mid[1])) != (tx, ty):
                problems.append(f"{key}: edge midpoint in tile {mid.tolist()}")
            if e.b <= e.a:
                problems.append(f"{key}: edge ends not in order ({e.a}, {e.b})")
            if (e.kind_flags & KIND_MASK) >= len(wf.KINDS) or e.kind_flags >> (wf.KIND_BITS + len(wf.FLAGS)):
                problems.append(f"{key}: bad kindFlags {e.kind_flags}")
            line = np.vstack([tile.nodes[e.a], e.interior, tile.nodes[e.b]]) + origin
            if (np.diff(line, axis=0) == 0).all(axis=1).any():
                problems.append(f"{key}: repeated vertex")
            length = polyline_m(line)
            longest = max(longest, length)
            ea.append(ids[e.a])
            eb.append(ids[e.b])
            ekf.append(e.kind_flags)
            elen.append(length)
            eway.append(way)
        if not used.all():
            problems.append(f"{key}: node without an edge")
        per_tile_components += len(set(local.labels().tolist()))

    nodes = np.array(coords, dtype=np.int64)
    a = np.array(ea, dtype=np.int64)
    b = np.array(eb, dtype=np.int64)
    kf = np.array(ekf, dtype=np.int64)
    if len(nodes) != manifest["nodes"] or len(a) != manifest["edges"]:
        problems.append(f"stitched {len(nodes)} nodes and {len(a)} edges, manifest says {manifest['nodes']} and {manifest['edges']}")
    if longest > max_edge_m + 0.5:
        problems.append(f"longest edge {longest:.2f} m")
    print(
        f"tiles: {len(manifest['tiles'])}, nodes: {len(nodes)}, edges: {len(a)}, "
        f"{sum(elen) / 1000:.0f} km in all, median edge {np.median(elen):.1f} m, longest edge {longest:.2f} m"
    )
    print(f"problems: {len(problems)}", *problems[:20], sep="\n  ")

    uf = UnionFind(len(nodes))
    for i, j in zip(a.tolist(), b.tolist()):
        uf.union(i, j)
    labels = uf.labels()
    sizes = component_sizes(labels)
    largest_label = collections.Counter(labels.tolist()).most_common(1)[0][0]
    print(f"components: {per_tile_components} summed over unstitched tiles, {len(sizes)} stitched")
    print(f"largest components: {sizes[:8]} ({sizes[0] / len(nodes):.2%} of nodes in the largest)")

    lon, lat = tf.units_to_lonlat(nodes[:, 0].astype(np.float64), nodes[:, 1].astype(np.float64))
    borough_of = np.full(len(nodes), "", dtype=object)
    for name, geom in boroughs.items():
        shapely.prepare(geom)
        borough_of[shapely.contains_xy(geom, lon, lat)] = name
    print("per borough: nodes, share in the citywide largest component, share in the borough's own largest component")
    for name in boroughs:
        mask = borough_of == name
        sub = UnionFind(len(nodes))
        for i, j in zip(a.tolist(), b.tolist()):
            if mask[i] and mask[j]:
                sub.union(i, j)
        sub_labels = np.array([sub.find(i) for i in np.flatnonzero(mask).tolist()])
        own = component_sizes(sub_labels)[0] / mask.sum()
        print(f"  {name}: {mask.sum()}, {(labels[mask] == largest_label).mean():.2%}, {own:.2%}")
    print(f"  outside every borough: {(borough_of == '').sum()}")
    print("next largest components: nodes, borough, center")
    by_label = collections.Counter(labels.tolist())
    for label, size in by_label.most_common(12)[1:]:
        members = labels == label
        where = collections.Counter(borough_of[members].tolist()).most_common(1)[0][0] or "outside"
        print(f"  {size}, {where}, {lat[members].mean():.4f},{lon[members].mean():.4f}")

    # Edges whose ends are in different boroughs, by way name.
    cross: collections.Counter[tuple[str, str, str, bool]] = collections.Counter()
    where: dict[tuple[str, str, str, bool], str] = {}
    bridge_or_tunnel = wf.FLAG_BIT["bridge"] | wf.FLAG_BIT["tunnel"]
    for i in np.flatnonzero(borough_of[a] != borough_of[b]).tolist():
        pair = sorted([borough_of[a[i]] or "outside", borough_of[b[i]] or "outside"])
        name = ways[str(eway[i])][0] or f"(unnamed {ways[str(eway[i])][1]})"
        group = (pair[0], pair[1], name, bool(kf[i] & bridge_or_tunnel))
        cross[group] += 1
        where.setdefault(group, f"{lat[a[i]]:.4f},{lon[a[i]]:.4f}")
    print("edges crossing between boroughs (pair: way name, bridge or tunnel, edges, first one's location):")
    for (p, q, name, bt), n in sorted(cross.items()):
        if "Manhattan" in (p, q):
            print(f"  {p} / {q}: {name}, {'bridge/tunnel' if bt else 'ground'}, {n}, {where[(p, q, name, bt)]}")
    others = sum(n for (p, q, _, _), n in cross.items() if "Manhattan" not in (p, q))
    print(f"  (and {others} edges between other boroughs or outside)")

    if "Manhattan" not in boroughs:
        return
    # Without bridges and tunnels, what does Manhattan's largest piece reach?
    nb = UnionFind(len(nodes))
    for i, j, k in zip(a.tolist(), b.tolist(), kf.tolist()):
        if not k & bridge_or_tunnel:
            nb.union(i, j)
    nb_labels = nb.labels()
    man = np.flatnonzero(borough_of == "Manhattan")
    top = collections.Counter(nb_labels[man].tolist()).most_common(1)[0][0]
    reach = collections.Counter(borough_of[nb_labels == top].tolist())
    print(f"without bridge or tunnel edges, Manhattan's largest component has nodes in: {dict(reach)}")

    # Spot checks.
    adj: list[list[tuple[int, float, int]]] = [[] for _ in range(len(nodes))]
    for e, (i, j, length) in enumerate(zip(a.tolist(), b.tolist(), elen)):
        adj[i].append((j, length, e))
        adj[j].append((i, length, e))

    def shortest(src: int, dst: int) -> tuple[float, list[int]]:
        dist = {src: 0.0}
        via: dict[int, int] = {}
        heap = [(0.0, src)]
        while heap:
            d, u = heapq.heappop(heap)
            if u == dst:
                break
            if d > dist[u]:
                continue
            for v, length, e in adj[u]:
                nd = d + length
                if nd < dist.get(v, math.inf):
                    dist[v] = nd
                    via[v] = e
                    heapq.heappush(heap, (nd, v))
        path: list[int] = []
        u = dst
        while u != src:
            e = via[u]
            path.append(e)
            u = int(a[e]) if int(b[e]) == u else int(b[e])
        return dist[dst], path[::-1]

    def walk(label: str, start: tuple[float, float], end: tuple[float, float]) -> None:
        src = nearest_node(nodes, *start)
        dst = nearest_node(nodes, *end)
        d, path = shortest(src, dst)
        by_name: collections.Counter[str] = collections.Counter()
        for e in path:
            by_name[ways[str(eway[e])][0] or "(unnamed)"] += elen[e]
        top_names = ", ".join(f"{n} {m:.0f} m" for n, m in by_name.most_common(4))
        print(f"spot check, {label}: {d:.0f} m over {len(path)} edges; most of it on {top_names}")

    walk("City Hall Park to Cadman Plaza (Brooklyn Bridge)", (-74.0046, 40.7126), (-73.9902, 40.6986))
    walk("Battery Park to Grand Army Plaza", (-74.0166, 40.7033), (-73.9690, 40.6744))
    walk("Columbus Circle to Bethesda Terrace (Central Park)", (-73.9819, 40.7681), (-73.9712, 40.7740))

    promenade = [w for w, (name, hw) in ways.items() if "Brooklyn Bridge" in name and hw in ("footway", "path", "pedestrian", "cycleway")]
    print(f"Brooklyn Bridge foot ways kept: {len(promenade)}: {sorted({tuple(ways[w]) for w in promenade})}")
    fdr_names = ("FDR Drive", "Franklin D. Roosevelt East River Drive")
    fdr_kept = collections.Counter(hw for name, hw in ways.values() if name in fdr_names)
    fdr_dropped = collections.Counter(reason for name, _, reason in dropped.values() if name in fdr_names)
    print(f"FDR Drive ways kept, by highway (its surface service roads): {dict(fdr_kept)}")
    print(f"FDR Drive ways dropped, by reason: {dict(fdr_dropped)}")
    if "motorway" in fdr_kept or "motorway_link" in fdr_kept:
        problems.append("part of the FDR Drive motorway is in the graph")
        print("  problem: part of the FDR Drive motorway is in the graph")

    if problems:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
