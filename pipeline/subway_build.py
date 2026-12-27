"""Build the subway map (`src/subway.geojson`) from the MTA's open data, and OpenStreetMap's for PATH, SEPTA Metro, PATCO, and Washington's Metro.

Lines of one color become one line, and colors that share a corridor share its path,
each with a `slot` that the app turns into a sideways offset, so they're drawn side by side.
See `SUBWAY.md`.
"""

import argparse
import json
import math
import re
import urllib.parse
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Literal, NotRequired, TypedDict

import numpy as np
from pyproj import Transformer
import shapely
from shapely import STRtree
from shapely.geometry import LineString, MultiLineString, Point, shape
from shapely.geometry.base import BaseGeometry
from shapely.ops import linemerge

LINES_URL = "https://data.ny.gov/resource/s692-irgq.geojson?$limit=5000&$order=objectid"
STATIONS_URL = "https://data.ny.gov/resource/39hk-dx4f.geojson?$limit=5000&$order=gtfs_stop_id"
# "2020 Neighborhood Tabulation Areas".
NEIGHBORHOODS_URL = "https://data.cityofnewyork.us/resource/9nt8-h7nd.geojson?$limit=500&$order=nta2020"
PATH_URL = "https://overpass-api.de/api/interpreter?" + urllib.parse.urlencode({
    "data": "[out:json][timeout:60];"
    "(relation[route=subway][network=PATH](40.6,-74.3,40.9,-73.9);"
    "node[railway=station][network=PATH](40.6,-74.3,40.9,-73.9););out geom;",
})

# SEPTA's subways, trolleys, and Norristown line, and PATCO, with the stops they serve.
PHILADELPHIA_URL = "https://overpass-api.de/api/interpreter?" + urllib.parse.urlencode({
    "data": "[out:json][timeout:120];"
    'relation[route~"^(subway|light_rail|tram)$"][network~"^(SEPTA|PATCO)$"](39.86,-75.29,40.14,-74.95)->.r;'
    ".r out geom;node(r.r:stop);out;",
})

# Washington's Metro, with the stops it serves.
WASHINGTON_URL = "https://overpass-api.de/api/interpreter?" + urllib.parse.urlencode({
    "data": "[out:json][timeout:120];"
    'relation[route=subway][network="Washington Metro"](38.78,-77.13,39.0,-76.90)->.r;'
    ".r out geom;node(r.r:stop);out;"
    'node[railway=station][network~"Washington Metro"];out;',
})

# "MTA Colors", https://data.ny.gov/d/3uhz-sej2, in the order that colors sharing a corridor are drawn.
COLORS = {
    "ACE": "#0062CF",
    "BDFM": "#EB6800",
    "NQRW": "#F6BC26",
    "123": "#D82233",
    "456": "#009952",
    "7": "#9A38A1",
    "G": "#799534",
    "JZ": "#8E5C33",
    "L": "#7C858C",
    "S": "#7C858C",
}
STATEN_ISLAND = "#08179C"
# One color for all of PATH, unlike any subway line's.
PATH = "#4A6FA5"
# SEPTA Metro's lines by their letter, and PATCO, in the colors on their maps, as OpenStreetMap has them.
PHILADELPHIA = {
    "L": "#0097D6",
    "B": "#F58220",
    "T": "#6EA516",
    "G": "#FFD700",
    "D": "#DC2E6B",
    "M": "#5F249F",
    "PATCO": "#DB5450",
}
# Metro's lines, by the abbreviations on its signs, which OpenStreetMap has the first letters of, and the colors that it has.
WASHINGTON = {
    "RD": "#BF0D3E",
    "OR": "#ED8B00",
    "SV": "#919D9D",
    "BL": "#009CDE",
    "YL": "#FFD100",
    "GR": "#00B140",
}
ORDER = [*dict.fromkeys(COLORS.values()), STATEN_ISLAND, PATH, *PHILADELPHIA.values(), *WASHINGTON.values()]

# In meters.
STEP = 10.0
SAME_CORRIDOR = 30.0
MIN_SHARED = 300.0
MIN_APART = 150.0
# Longer than lines are near each other where they cross at a slant.
MIN_CONTACT = 150.0
# A line that comes near a corridor joins it within this far, once it gets nearer by less than this with each step.
MAX_MERGE = 150.0
MIN_NEARER = 0.5
TOLERANCE = 4.0
# A station this near a neighborhood is in it, such as one under the street beside a park.
NEAR_NEIGHBORHOOD = 500.0
# Platforms of one name this near each other are one station.
SAME_STATION = 250.0

type Coordinates = list[tuple[float, float]]


class Geometry(TypedDict):
    type: Literal["LineString", "Point"]
    coordinates: Coordinates | tuple[float, float]


class LineProperties(TypedDict):
    color: str
    slot: float


class StationProperties(TypedDict):
    name: str
    # The lines that stop there, and the color of each, with spaces between.
    routes: str
    colors: str
    # The neighborhood and borough, in New York, since many stations there share a name.
    area: NotRequired[str]


class Feature(TypedDict):
    type: Literal["Feature"]
    properties: LineProperties | StationProperties
    geometry: Geometry


@dataclass
class Edge:
    """A stretch of track, and the colors that run along it."""

    points: Coordinates
    colors: set[str]


def color_of(service: str) -> str:
    """The color of a service such as `A`, `5 Peak`, `SF` (a shuttle), or `SIR`."""
    if service == "SIR":
        return STATEN_ISLAND
    for routes, color in COLORS.items():
        if service[0] in routes:
            return color
    raise ValueError(f"unknown service {service!r}")


def philadelphia_color(ref: str) -> str:
    return PHILADELPHIA[ref if ref == "PATCO" else ref[0]]


def washington_line(ref: str) -> str:
    """`RD` for `R`."""
    return next(line for line in WASHINGTON if line[0] == ref)


def area_name(neighborhood: str, borough: str) -> str:
    """Such as "Upper West Side, Manhattan" for "Upper West Side (Central)"."""
    return f"{re.sub(r" \([^)]*\)", "", neighborhood)}, {borough}"


def area_of(point: Point, areas: list[tuple[str, BaseGeometry]]) -> str | None:
    """The neighborhood that a point is in or beside, in meters."""
    name, area = min(areas, key=lambda known: known[1].distance(point))
    return name if area.distance(point) < NEAR_NEIGHBORHOOD else None


def resample(line: LineString) -> Coordinates:
    count = max(1, math.ceil(line.length / STEP))
    return [(p.x, p.y) for p in (line.interpolate(i / count, normalized=True) for i in range(count + 1))]


def runs(mask: list[bool]) -> list[tuple[bool, int, int]]:
    """The stretches of equal values, as `(value, start, end)` with `end` excluded."""
    out: list[tuple[bool, int, int]] = []
    start = 0
    for i in range(1, len(mask) + 1):
        if i == len(mask) or mask[i] != mask[start]:
            out.append((mask[start], start, i))
            start = i
    return out


def smooth(mask: list[bool]) -> list[bool]:
    """Ignore brief separations within a shared corridor, then brief contacts such as crossings.

    A separation is only within a corridor if there's more than a brief contact on both sides of it.
    Otherwise, a line that crosses another just before joining it would be pulled over to where they cross.
    """
    mask = list(mask)
    found = runs(mask)
    for before, (along, start, end), after in zip(found, found[1:], found[2:], strict=False):
        if not along and (end - start) * STEP < MIN_APART and all((q - p) * STEP >= MIN_CONTACT for _, p, q in (before, after)):
            mask[start:end] = [True] * (end - start)
    for along, start, end in runs(mask):
        if along and (end - start) * STEP < MIN_SHARED and end - start < len(mask):
            mask[start:end] = [False] * (end - start)
    return mask


def near(points: Coordinates, lines: list[Coordinates]) -> list[bool]:
    tree = STRtree([LineString(line) for line in lines])
    close = set(tree.query([Point(p) for p in points], predicate="dwithin", distance=SAME_CORRIDOR)[0].tolist())
    return [i in close for i in range(len(points))]


def nearest(point: tuple[float, float], lines: list[Coordinates]) -> tuple[float, float]:
    target = Point(point)
    line = min((LineString(line) for line in lines), key=target.distance)
    found = line.interpolate(line.project(target))
    return (found.x, found.y)


class Stretches:
    """Some lines, to find what runs beside them."""

    def __init__(self, lines: list[Coordinates]) -> None:
        # The stretches between points, so that only those nearby are looked at.
        ends = np.array([(*a, *b) for line in lines for a, b in zip(line, line[1:], strict=False)]).reshape(-1, 2, 2)
        self.pieces = shapely.linestrings(ends)
        lengths = [len(line) - 1 for line in lines]
        self.owner = np.repeat(np.arange(len(lines)), lengths)
        self.first = np.concatenate([np.arange(n) == 0 for n in lengths])
        self.last = np.concatenate([np.arange(n) == n - 1 for n in lengths])
        self.tree = STRtree(self.pieces)

    def beside(self, points: Coordinates) -> list[bool]:
        """Which points are near a line and between its ends, not past them, and the point to each side of those, to reach the ends."""
        shapes = shapely.points(np.array(points))
        i, j = self.tree.query(shapes, predicate="dwithin", distance=SAME_CORRIDOR)
        apart = shapely.distance(self.pieces[j], shapes[i])
        at = shapely.line_locate_point(self.pieces[j], shapes[i], normalized=True)
        past = (self.first[j] & (at <= 0)) | (self.last[j] & (at >= 1))
        # Only the nearest stretch of each line counts, by point and line.
        order = np.lexsort((apart, self.owner[j], i))
        i, owner, past = i[order], self.owner[j][order], past[order]
        nearest_first = np.concatenate([[True], (np.diff(i) != 0) | (np.diff(owner) != 0)])[: len(i)]
        mask = np.zeros(len(points), bool)
        mask[i[nearest_first & ~past]] = True
        return [bool(mask[max(0, k - 1) : k + 2].any()) for k in range(len(mask))]


def meeting(points: Coordinates, paths: list[Coordinates]) -> int:
    """How many points a line that's come near a corridor goes on for until it's alongside: while it still gets nearer."""
    reach = min(round(MAX_MERGE / STEP), len(points) // 3)
    apart = shapely.distance(shapely.MultiLineString(paths), shapely.points(np.array(points[: reach + 1])))
    count = 0
    while count < reach and apart[count + 1] < apart[count] - MIN_NEARER:
        count += 1
    return count


def add_line(edges: list[Edge], points: Coordinates, color: str) -> list[Edge]:
    """Add a color's track, reusing the path of any corridor that's already there."""
    if not edges:
        return [Edge(points, {color})]
    paths = [edge.points for edge in edges]
    added: list[Edge] = []
    shared: list[Coordinates] = []
    stretches = runs(smooth(near(points, paths)))
    # Where each stretch along a corridor begins and ends, once the line is alongside it.
    cuts = [0] * (len(stretches) + 1)
    for i, (along, start, end) in enumerate(stretches):
        if along:
            stretch = points[start:end]
            cuts[i] = start + (meeting(stretch, paths) if start > 0 else 0)
            cuts[i + 1] = end - (meeting(stretch[::-1], paths) if end < len(points) else 0)
        elif i == len(stretches) - 1:
            cuts[i + 1] = end
    for i, (along, _, _) in enumerate(stretches):
        start, end = cuts[i], cuts[i + 1]
        if along:
            shared.append(points[start:end])
            continue
        # Reach the corridor that this branch leaves or joins.
        branch = points[start:end]
        if start > 0:
            branch = [nearest(points[start - 1], paths), *branch]
        if end < len(points):
            branch = [*branch, nearest(points[end], paths)]
        if len(branch) > 1:
            added.append(Edge(branch, {color}))
    shared = [path for path in shared if len(path) > 1]
    out: list[Edge] = []
    corridors = Stretches(shared) if shared else None
    for edge in edges:
        if corridors is None or color in edge.colors:
            out.append(edge)
            continue
        for along, start, end in runs(smooth(corridors.beside(edge.points))):
            # Neighboring stretches meet at a point.
            piece = edge.points[start : end + 1]
            if len(piece) > 1:
                out.append(Edge(piece, edge.colors | {color} if along else set(edge.colors)))
    out += added
    # A color can follow several corridors, each too briefly to share. Give it its own path there.
    for path in shared:
        drawn = [edge.points for edge in out if color in edge.colors]
        for covered, start, end in runs(near(path, drawn) if drawn else [False] * len(path)):
            if not covered:
                gap = path[max(0, start - 1) : end + 1]
                if start > 0:
                    gap = [nearest(gap[0], drawn), *gap]
                if end < len(path):
                    gap = [*gap, nearest(gap[-1], drawn)]
                if len(gap) > 1:
                    out.append(Edge(gap, {color}))
    return out


def line_features(edges: list[Edge], to_degrees: Callable[[float, float], tuple[float, float]]) -> list[Feature]:
    features: list[Feature] = []
    for edge in edges:
        points = edge.points
        # Point every path northeast, so that colors keep their sides from one stretch to the next.
        if points[-1][0] + points[-1][1] < points[0][0] + points[0][1]:
            points = points[::-1]
        simple = LineString(points).simplify(TOLERANCE)
        coordinates = [rounded(to_degrees(x, y)) for x, y in simple.coords]
        colors = sorted(edge.colors, key=ORDER.index)
        for i, color in enumerate(colors):
            features.append({
                "type": "Feature",
                "properties": {"color": color, "slot": i - (len(colors) - 1) / 2},
                "geometry": {"type": "LineString", "coordinates": coordinates},
            })
    return features


def rounded(point: tuple[float, float]) -> tuple[float, float]:
    return (round(point[0], 5), round(point[1], 5))


class Position(TypedDict):
    lon: float
    lat: float


class Member(TypedDict):
    type: str
    role: str
    ref: int
    geometry: NotRequired[list[Position]]


class Element(TypedDict):
    """A station (a node) or service (a relation) from Overpass."""

    type: Literal["node", "relation"]
    id: int
    tags: dict[str, str]
    lon: NotRequired[float]
    lat: NotRequired[float]
    members: NotRequired[list[Member]]


def download(url: str, path: Path) -> str:
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        request = urllib.request.Request(url, headers={"User-Agent": "subway-map-build/1.0"})
        with urllib.request.urlopen(request, timeout=300) as response:
            path.write_bytes(response.read())
    return path.read_text(encoding="utf-8")


def fetch(url: str, path: Path) -> list[dict[str, object]]:
    features: list[dict[str, object]] = json.loads(download(url, path))["features"]
    return features


def tracks_of(element: Element, to_meters: Transformer) -> list[LineString]:
    """A service's tracks, joined end to end."""
    # Platforms have a role, and tracks don't.
    ways = [
        LineString([to_meters.transform(p["lon"], p["lat"]) for p in member["geometry"]])
        for member in element.get("members", [])
        if member["type"] == "way" and member["role"] == "" and "geometry" in member
    ]
    if not ways:
        return []
    merged = linemerge(ways)
    return list(getattr(merged, "geoms", [merged]))


def name_stops(stops: list[Element], stations: list[Element], to_meters: Transformer) -> list[Element]:
    """Each stop with its station's name, for the stops with no name or with one that no station has (a misspelled one)."""
    names = {station["tags"]["name"] for station in stations}
    at = [Point(to_meters.transform(station["lon"], station["lat"])) for station in stations]
    named: list[Element] = []
    for stop in stops:
        if stop["tags"].get("name") not in names:
            here = Point(to_meters.transform(stop["lon"], stop["lat"]))
            nearest = min(range(len(at)), key=lambda i: at[i].distance(here))
            if at[nearest].distance(here) < SAME_STATION:
                stop = {**stop, "tags": {**stop["tags"], "name": stations[nearest]["tags"]["name"]}}
        named.append(stop)
    return named


def stations_of(
    services: list[Element], stops: dict[int, Element], to_meters: Transformer, color: Callable[[str], str]
) -> list[Feature]:
    """One station for all the platforms of a name, with every service that stops there.

    Leaves out the trolleys' stops on the street, which are on every other corner.
    """
    found: list[tuple[str, list[Element], set[str]]] = []
    for service in services:
        for member in service.get("members", []):
            stop = stops.get(member["ref"]) if member["type"] == "node" and member["role"] == "stop" else None
            if stop is None or "name" not in stop["tags"] or stop["tags"].get("railway") == "tram_stop":
                continue
            name = stop["tags"]["name"]
            at = Point(to_meters.transform(stop["lon"], stop["lat"]))
            for other, platforms, routes in found:
                first = Point(to_meters.transform(platforms[0]["lon"], platforms[0]["lat"]))
                if other.lower() == name.lower() and first.distance(at) < SAME_STATION:
                    platforms.append(stop)
                    routes.add(service["tags"]["ref"])
                    break
            else:
                found.append((name, [stop], {service["tags"]["ref"]}))
    return [
        {
            "type": "Feature",
            "properties": {
                "name": name,
                "routes": " ".join(sorted(routes)),
                "colors": " ".join(color(route) for route in sorted(routes)),
            },
            "geometry": {
                "type": "Point",
                "coordinates": rounded((
                    sum(stop["lon"] for stop in platforms) / len(platforms),
                    sum(stop["lat"] for stop in platforms) / len(platforms),
                )),
            },
        }
        for name, platforms, routes in found
    ]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("raw", type=Path, help="directory for the downloads, reused if they're there")
    parser.add_argument("output", type=Path)
    args = parser.parse_args()

    to_meters = Transformer.from_crs("EPSG:4326", "EPSG:32618", always_xy=True)
    to_degrees = Transformer.from_crs("EPSG:32618", "EPSG:4326", always_xy=True)

    tracks: list[tuple[str, LineString]] = []
    for feature in fetch(LINES_URL, args.raw / "lines.json"):
        properties = feature["properties"]
        assert isinstance(properties, dict)
        geometry = shape(feature["geometry"])
        assert isinstance(geometry, MultiLineString)
        for part in geometry.geoms:
            line = LineString([to_meters.transform(x, y) for x, y, *_ in part.coords])
            tracks.append((color_of(str(properties["service"])), line))
    path_elements: list[Element] = json.loads(download(PATH_URL, args.raw / "path.json"))["elements"]
    for element in path_elements:
        tracks += [(PATH, line) for line in tracks_of(element, to_meters)]
    philadelphia: list[Element] = json.loads(download(PHILADELPHIA_URL, args.raw / "philadelphia.json"))["elements"]
    services = [
        element for element in philadelphia
        # Detours that trolleys take when their tunnel is closed.
        if element["type"] == "relation" and "diverted" not in element["tags"]["name"]
    ]
    for service in services:
        ref = service["tags"]["ref"]
        tracks += [(philadelphia_color(ref), line) for line in tracks_of(service, to_meters)]
    washington: list[Element] = json.loads(download(WASHINGTON_URL, args.raw / "washington.json"))["elements"]
    metro = [element for element in washington if element["type"] == "relation"]
    for service in metro:
        line_name = service["tags"]["ref"] = washington_line(service["tags"]["ref"])
        tracks += [(WASHINGTON[line_name], line) for line in tracks_of(service, to_meters)]
    # The longest first, so corridors are split as little as possible.
    tracks.sort(key=lambda track: (ORDER.index(track[0]), -track[1].length))
    edges: list[Edge] = []
    for color, line in tracks:
        if line.length >= STEP:
            edges = add_line(edges, resample(line), color)
    lines = line_features(edges, to_degrees.transform)

    areas: list[tuple[str, BaseGeometry]] = []
    for feature in fetch(NEIGHBORHOODS_URL, args.raw / "neighborhoods.json"):
        properties = feature["properties"]
        assert isinstance(properties, dict)
        # The rest are parks, cemeteries, and airports.
        if properties["ntatype"] == "0":
            name = area_name(str(properties["ntaname"]), str(properties["boroname"]))
            areas.append((name, shapely.transform(shape(feature["geometry"]), to_meters.transform, interleaved=False)))

    stations: list[Feature] = []
    for feature in fetch(STATIONS_URL, args.raw / "stations.json"):
        properties = feature["properties"]
        assert isinstance(properties, dict)
        point = shape(feature["geometry"])
        assert isinstance(point, Point)
        routes = str(properties["daytime_routes"])
        station: StationProperties = {
            "name": str(properties["stop_name"]),
            "routes": routes,
            "colors": " ".join(color_of(route) for route in routes.split()),
        }
        if (area := area_of(Point(to_meters.transform(point.x, point.y)), areas)) is not None:
            station["area"] = area
        stations.append({
            "type": "Feature",
            "properties": station,
            "geometry": {"type": "Point", "coordinates": rounded((point.x, point.y))},
        })
    for element in path_elements:
        if element["type"] == "node" and "lon" in element and "lat" in element:
            station = {"name": element["tags"]["name"], "routes": "PATH", "colors": PATH}
            # Not New Jersey's.
            if (area := area_of(Point(to_meters.transform(element["lon"], element["lat"])), areas)) is not None:
                station["area"] = area
            stations.append({
                "type": "Feature",
                "properties": station,
                "geometry": {"type": "Point", "coordinates": rounded((element["lon"], element["lat"]))},
            })

    stops = {element["id"]: element for element in philadelphia if element["type"] == "node"}
    stations += stations_of(services, stops, to_meters, philadelphia_color)
    nodes = [element for element in washington if element["type"] == "node"]
    named = [node for node in nodes if node["tags"].get("railway") == "station" and "name" in node["tags"]]
    stops = {stop["id"]: stop for stop in name_stops(nodes, named, to_meters)}
    stations += stations_of(metro, stops, to_meters, WASHINGTON.__getitem__)

    features = lines + stations
    body = ",\n".join(json.dumps(feature, separators=(",", ":"), ensure_ascii=False) for feature in features)
    args.output.write_text(f'{{"type":"FeatureCollection","features":[\n{body}\n]}}\n', encoding="utf-8")
    print(f"{len(lines)} lines, {len(stations)} stations, {args.output.stat().st_size / 1000:.0f} kB")


if __name__ == "__main__":
    main()
