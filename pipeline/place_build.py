"""Build the search of a city's places from an OpenStreetMap extract: shops, stations, parks, landmarks, and neighborhoods by name.

The app searches on the device, so that nothing typed leaves it, and downloads only the part that a query needs:
each word of a name puts the place in the file of its first two letters or digits, `<out_dir>/<city>/<xx>.json`.
`<out_dir>/<city>/manifest.json` lists the files there are. See `PLACES.md`.
"""

import argparse
import json
import re
import shutil
import unicodedata
from collections import defaultdict
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

import osmium
import shapely

from cities import CITIES, City, add_city_argument

FORMAT = "places1"
# The tags that make something a place to walk to, the most telling first, and the values that don't.
KEYS: dict[str, set[str]] = {
    "railway": {"subway_entrance", "abandoned", "disused", "razed", "construction", "proposed", "rail", "subway", "light_rail", "platform",
                "switch", "signal", "yard", "junction", "spur", "tram", "service_station", "level_crossing", "crossing", "stop", "site",
                "buffer_stop", "signal_box", "ventilation_shaft"},
    "aeroway": {"runway", "taxiway", "gate", "apron", "parking_position"},
    "tourism": {"information"},
    "amenity": {"parking", "parking_space", "parking_entrance", "bicycle_parking", "bench", "waste_basket", "vending_machine", "atm",
                "bicycle_rental", "charging_station", "shelter", "drinking_water", "post_box", "loading_dock", "car_sharing"},
    "shop": {"vacant"},
    "leisure": {"pitch", "swimming_pool", "track", "picnic_table", "slipway"},
    "historic": {"district"},
    "healthcare": set(),
    "office": set(),
    "craft": set(),
    "club": set(),
    "natural": {"tree", "coastline", "wetland", "wood", "scrub", "bay", "strait", "peak"},
    "place": {"city", "town", "county", "state", "region", "locality", "borough", "plot", "sea", "ocean"},
    "man_made": {"surveillance", "utility_pole", "street_cabinet", "manhole", "pipeline", "storage_tank", "monitoring_station",
                 "buoy", "ventilation_shaft"},
    "landuse": {"residential", "construction", "railway", "industrial", "commercial", "retail", "grass", "brownfield", "garages"},
    "building": {"ventilation_shaft"},
}
# Starts the kind of a railway's station, before the railway's name.
RAIL = "rail:"
# These alone don't say what a place is.
VAGUE = {"yes", "no"}
# So common in names that nobody finds a place by them alone.
SKIPPED_WORDS = {"the", "of", "and", "at", "in", "on", "for", "to"}
# Coordinates are in units of this many to a degree, about a meter.
DEGREE_UNITS = 100_000
# Copies of a place mapped as a point and an outline, or by its parts, are this near, in degrees.
SAME_DEG = 0.0015


@dataclass(frozen=True)
class Place:
    name: str
    # Its other names, to be found by.
    also: str
    kind: str
    lng: float
    lat: float
    # Has a page on Wikipedia or Wikidata of its own, so it's likelier to be the one meant.
    notable: bool


def words(text: str) -> list[str]:
    """The words of a name to find it by, as `searchWords` in `src/placeSearch.ts` splits them."""
    plain = "".join(c for c in unicodedata.normalize("NFKD", text.lower()) if not unicodedata.combining(c))
    return [word for word in re.split(r"[^a-z0-9]+", re.sub(r"['\u2019.]", "", plain)) if word]


def railway_of(tags: dict[str, str]) -> str | None:
    """The railways of a station that isn't the subway's, a trolley's, or a funicular's, such as "LIRR" or "Amtrak, NJ Transit, LIRR"."""
    network = tags.get("network", "")
    if tags.get("railway") not in ("station", "halt") or tags.get("subway") == "yes" or network == "":
        return None
    if "station" in tags and not network.startswith("AirTrain"):
        return None
    return ", ".join(name.strip() for name in network.split(";"))


def kind_of(tags: dict[str, str]) -> str | None:
    if (railway := railway_of(tags)) is not None:
        return RAIL + railway
    if tags.get("railway") in KEYS["railway"] and "station" not in tags.get("public_transport", ""):
        return None
    for key, unwanted in KEYS.items():
        value = tags.get(key)
        if value is not None and value not in unwanted and value not in VAGUE:
            return "station" if key == "railway" and value in ("station", "halt", "tram_stop") else value.split(";")[0]
    return "building" if tags.get("building", "no") != "no" else None


def place_of(tags: dict[str, str], lng: float, lat: float) -> Place | None:
    name = (tags.get("name:en") or tags.get("name") or "").strip()
    kind = kind_of(tags)
    if name == "" or kind is None or not words(name):
        return None
    known = set(words(name))
    others = [tags.get(key, "") for key in ("name", "alt_name", "short_name", "official_name", "old_name", "loc_name")]
    also = " ".join(dict.fromkeys(word for other in others for word in words(other) if word not in known))
    return Place(name, also, kind, lng, lat, "wikidata" in tags or "wikipedia" in tags)


def read(pbf: Path, city: City) -> list[Place]:
    west, south, east, north = city.bbox
    limits: shapely.Geometry | None = None
    shapes = osmium.geom.WKBFactory()
    found: list[Place] = []
    processor = osmium.FileProcessor(str(pbf)).with_areas(osmium.filter.KeyFilter("name")).with_filter(osmium.filter.KeyFilter("name"))
    for item in processor:
        if item.is_node():
            lng, lat = item.lon, item.lat
        elif item.is_area():
            if not item.from_way() and item.orig_id() == city.relation:
                limits = shapely.from_wkb(shapes.create_multipolygon(item))
            edge = [(node.lon, node.lat) for ring in item.outer_rings() for node in ring]
            if not edge:
                continue
            lngs, lats = zip(*edge, strict=True)
            lng, lat = (min(lngs) + max(lngs)) / 2, (min(lats) + max(lats)) / 2
        else:
            continue
        if west < lng < east and south < lat < north and (place := place_of({t.k: t.v for t in item.tags}, lng, lat)) is not None:
            found.append(place)
    if limits is None:
        raise RuntimeError(f"{city.name}'s limits aren't in {pbf}")
    shapely.prepare(limits)
    inside = shapely.contains_xy(limits, [p.lng for p in found], [p.lat for p in found])
    return [place for place, keep in zip(found, inside, strict=True) if keep]


def distinct(places: list[Place]) -> list[Place]:
    """Without the copies of one place, keeping the notable one, and in an order that puts neighbors together."""
    kept: dict[tuple[str, str], list[Place]] = defaultdict(list)
    for place in sorted(places, key=lambda p: (not p.notable, p.kind == "building", p.lng, p.lat, p.also)):
        # A railway's station can have the name of the subway's, or of another railway's, beside it.
        copies = kept[" ".join(words(place.name)), place.kind if place.kind == "station" or place.kind.startswith(RAIL) else ""]
        if all(abs(place.lng - copy.lng) > SAME_DEG or abs(place.lat - copy.lat) > SAME_DEG for copy in copies):
            copies.append(place)
    return sorted((p for copies in kept.values() for p in copies), key=lambda p: (round(p.lng * 100), p.lat, p.lng, p.name))


def write(places: list[Place], out_dir: Path, source: dict[str, object]) -> dict[str, int]:
    """Write the files, and return the size of each."""
    files: dict[str, list[Place]] = defaultdict(list)
    for place in places:
        for start in {word[:2] for word in [*words(place.name), *place.also.split()] if len(word) > 1 and word not in SKIPPED_WORDS}:
            files[start].append(place)
    shutil.rmtree(out_dir, ignore_errors=True)
    out_dir.mkdir(parents=True)
    sizes = {}
    for start, group in files.items():
        kinds = sorted({place.kind for place in group})
        rows: list[list[str | int]] = []
        x = y = 0
        for place in group:
            lng, lat = round(place.lng * DEGREE_UNITS), round(place.lat * DEGREE_UNITS)
            rows.append([place.name, kinds.index(place.kind), lng - x, lat - y, int(place.notable), *([place.also] if place.also else [])])
            x, y = lng, lat
        text = json.dumps({"format": FORMAT, "kinds": kinds, "places": rows}, ensure_ascii=False, separators=(",", ":"))
        (out_dir / f"{start}.json").write_text(text, encoding="utf-8")
        sizes[start] = len(text)
    manifest = {"format": FORMAT, "source": source, "places": len(places), "files": sorted(files)}
    (out_dir / "manifest.json").write_text(json.dumps(manifest, separators=(",", ":")) + "\n", encoding="utf-8")
    return sizes


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pbf", type=Path, help="the `.osm.pbf` extract that `walk_build.py` reads")
    parser.add_argument("out_dir", type=Path, help="gets a directory for the city")
    add_city_argument(parser)
    args = parser.parse_args()
    places = distinct(read(args.pbf, CITIES[args.city]))
    source: dict[str, object] = {
        "data": "OpenStreetMap", "license": "ODbL-1.0", "attribution": "© OpenStreetMap contributors",
        "built": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    sizes = write(places, args.out_dir / args.city, source)
    largest = sorted(sizes, key=lambda start: -sizes[start])[:5]
    print(f"{len(places)} places in {len(sizes)} files, {sum(sizes.values()) / 1e6:.1f} MB; largest: {[(s, sizes[s] // 1000) for s in largest]} KB")


if __name__ == "__main__":
    main()
