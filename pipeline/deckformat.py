"""The deck tiles that the app downloads: an index, and a file of decks for each zoom-12 tile.

`DECKS.md` documents the format, and `src/decks.ts` reads it.
`merge_cities.py` writes it for all the cities. Run by itself, this writes it for one city's `decks.json`.
"""

import argparse
import hashlib
import json
import shutil
from pathlib import Path
from typing import NamedTuple, TypedDict, cast

import numpy as np

import tileformat as tf

CITY_FORMAT = "decks1"
FORMAT = "decks3"
ZOOM = 12
# A `beam` is a part of a bridge that isn't walked on: its towers, trusses, and higher decks.
# Kinds are only ever added at the end, so a city built before the last ones were has the first of them.
KINDS = ["road", "rail", "foot", "beam"]
# Units per degree, per meter of a deck's top or a beam's bottom, and per meter of the ground under it.
DEGREE_UNITS = 1_000_000
TOP_UNITS = 2
GROUND_UNITS = 10

type Ring = list[list[float]]


class Deck(NamedTuple):
    kind: int
    top_m: float
    ground_m: float
    rings: list[Ring]
    # Of a beam. The app knows how thick the other kinds are.
    bottom_m: float | None = None


class DeckDocument(TypedDict):
    """A city's `decks.json`, or several cities' joined."""

    format: str
    source: object
    kinds: list[str]
    decks: list[Deck]


class IndexTile(TypedDict):
    x: int
    y: int
    west: float
    south: float
    east: float
    north: float
    maxTopM: float
    decks: int
    bytes: int


def units(value: float, per: int) -> int:
    """A value as an integer count of units, refusing one that isn't."""
    count = round(value * per)
    if count / per != value:
        raise ValueError(f"{value} is not a multiple of 1/{per}")
    return count


def encode_rings(rings: list[Ring], last: tuple[int, int]) -> tuple[list[list[int]], tuple[int, int]]:
    """Each ring as `[dlon, dlat, ...]` from the point before, starting from `last`, and the last point."""
    lon, lat = last
    out: list[list[int]] = []
    for ring in rings:
        flat: list[int] = []
        for point in ring:
            x, y = units(point[0], DEGREE_UNITS), units(point[1], DEGREE_UNITS)
            flat += [x - lon, y - lat]
            lon, lat = x, y
        out.append(flat)
    return out, (lon, lat)


def encode_tile(x: int, y: int, decks: list[Deck]) -> bytes:
    last = (0, 0)
    rows: list[list[object]] = []
    for deck in decks:
        rings, last = encode_rings(deck.rings, last)
        rows.append([deck.kind, units(deck.top_m, TOP_UNITS), units(deck.ground_m, GROUND_UNITS), rings, *([] if deck.bottom_m is None else [units(deck.bottom_m, TOP_UNITS)])])
    return dump({"format": FORMAT, "x": x, "y": y, "decks": rows})


def decode_tile(data: bytes) -> list[Deck]:
    """Invert `encode_tile`."""
    lon = lat = 0
    decks: list[Deck] = []
    for kind, top, ground, flat_rings, *bottom in json.loads(data)["decks"]:
        rings: list[Ring] = []
        for flat in flat_rings:
            ring: Ring = []
            for dlon, dlat in zip(flat[::2], flat[1::2], strict=True):
                lon += dlon
                lat += dlat
                ring.append([lon / DEGREE_UNITS, lat / DEGREE_UNITS])
            rings.append(ring)
        decks.append(Deck(kind, top / TOP_UNITS, ground / GROUND_UNITS, rings, bottom[0] / TOP_UNITS if bottom else None))
    return decks


def box_of(decks: list[Deck]) -> tuple[float, float, float, float]:
    """West, south, east, and north of the decks' outer rings."""
    points = [point for deck in decks for point in deck.rings[0]]
    lons = [point[0] for point in points]
    lats = [point[1] for point in points]
    return min(lons), min(lats), max(lons), max(lats)


def tile_of(deck: Deck) -> tuple[int, int]:
    """The tile holding the center of a deck's box."""
    west, south, east, north = box_of([deck])
    x, y = tf.lonlat_to_units(np.array([(west + east) / 2]), np.array([(south + north) / 2]))
    side = 1 << (tf.COORD_ZOOM - ZOOM)
    return int(x[0] // side), int(y[0] // side)


def dump(document: object) -> bytes:
    return (json.dumps(document, separators=(",", ":"), ensure_ascii=False) + "\n").encode()


def read_city(path: Path) -> DeckDocument:
    document = json.loads(path.read_text(encoding="utf-8"))
    if document["format"] != CITY_FORMAT:
        raise ValueError(f"{path} is not in the format {CITY_FORMAT}")
    if document["kinds"] != KINDS[: len(document["kinds"])]:
        raise ValueError(f"{path} has other kinds: {document['kinds']}")
    document["kinds"] = KINDS
    document["decks"] = [Deck(*row) for row in document["decks"]]
    return cast(DeckDocument, document)


def write_tiles(out_dir: Path, document: DeckDocument) -> int:
    """Write `index.json` and `12/<x>/<y>.json` for the decks, each tile's in the order given. Returns how many tiles."""
    by_tile: dict[tuple[int, int], list[Deck]] = {}
    for deck in document["decks"]:
        by_tile.setdefault(tile_of(deck), []).append(deck)
    # All of it is encoded first, so that a failure leaves the last tiles as they were.
    files = {(x, y): encode_tile(x, y, decks) for (x, y), decks in sorted(by_tile.items())}
    # The app's URLs carry a hash of the index, so it must change whenever any tile does.
    digest = hashlib.sha256()
    tiles: list[IndexTile] = []
    for (x, y), data in files.items():
        decks = by_tile[x, y]
        west, south, east, north = box_of(decks)
        digest.update(data)
        tiles.append(
            {
                "x": x,
                "y": y,
                "west": west,
                "south": south,
                "east": east,
                "north": north,
                "maxTopM": max(deck.top_m for deck in decks),
                "decks": len(decks),
                "bytes": len(data),
            }
        )
    shutil.rmtree(out_dir / str(ZOOM), ignore_errors=True)
    for (x, y), data in files.items():
        path = out_dir / str(ZOOM) / str(x) / f"{y}.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    index = {
        "format": FORMAT,
        "source": document["source"],
        "kinds": document["kinds"],
        "sha256": digest.hexdigest(),
        "tiles": tiles,
    }
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "index.json").write_bytes(dump(index))
    return len(tiles)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("decks", type=Path, help="a city's `decks.json`")
    parser.add_argument("out_dir", type=Path)
    args = parser.parse_args()
    print(f"{write_tiles(args.out_dir, read_city(args.decks))} tiles")


if __name__ == "__main__":
    main()
