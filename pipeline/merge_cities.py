"""Join each city's data into the one map that's served.

Every city's tiles are on the same worldwide grid, so joining them is putting them side by side:
the app loads the tiles around what it shows, wherever that is, and never asks which city it's in.
Takes one data directory per city, each with `buildings/`, `trees/`, `walk/`, `terrain/`, and `decks/`.
The decks, one file for each city, are cut into tiles here (`deckformat.py`).
Building and tree tiles of the formats before the current ones are re-encoded (`upgrade_tiles.py`),
the areas closed to the public that `closed_build.py` finds go in one file beside the walking tiles,
and each layer's manifest is written the compact way the app reads (`served_manifest.py`). See `PHILLY.md`.
"""

import argparse
import hashlib
import json
import os
import shutil
from pathlib import Path
from typing import cast

import closed_build
from deckformat import DeckDocument, read_city, write_tiles
from served_manifest import Manifest, served_manifest
from upgrade_tiles import upgrade_layer

TILED = ["buildings", "trees", "walk", "terrain"]
# How each total over a manifest's tiles joins with another city's.
SUMS = {"buildings", "trees", "nodes", "edges"}
LARGEST = {"maxHeightM", "maxTopM", "maxRadiusM", "maxOverhangM", "maxM"}
SMALLEST = {"minM"}


def merge_manifests(manifests: list[Manifest]) -> Manifest:
    """One manifest of all their tiles. Whatever isn't a total, a source, or the tiles must be the same in all."""
    first = manifests[0]
    out: Manifest = {}
    for key, value in first.items():
        if any(set(m) != set(first) for m in manifests):
            raise ValueError("the manifests have different fields")
        values = [m[key] for m in manifests]
        if key == "source":
            out[key] = {"cities": values}
        elif key == "tiles":
            tiles = sorted(
                (tile for m in manifests for tile in cast(list[dict[str, int]], m[key])), key=lambda t: (t["x"], t["y"])
            )
            if len({(t["x"], t["y"]) for t in tiles}) != len(tiles):
                raise ValueError("two cities have the same tile")
            out[key] = tiles
        elif key in SUMS:
            out[key] = sum(cast(list[int], values))
        elif key in LARGEST:
            out[key] = max(cast(list[float], values))
        elif key in SMALLEST:
            out[key] = min(cast(list[float], values))
        elif all(v == value for v in values):
            out[key] = value
        else:
            raise ValueError(f"{key} differs: {values}")
    return out


def merge_decks(documents: list[DeckDocument]) -> DeckDocument:
    first = documents[0]
    if any((d["format"], d["kinds"]) != (first["format"], first["kinds"]) for d in documents):
        raise ValueError("the decks have different formats")
    return {
        "format": first["format"],
        "source": {"cities": [d["source"] for d in documents]},
        "kinds": first["kinds"],
        "decks": [deck for d in documents for deck in d["decks"]],
    }


def read(path: Path) -> Manifest:
    return cast(Manifest, json.loads(path.read_text(encoding="utf-8")))


def read_closed(city: Path) -> closed_build.ClosedFile:
    return cast(closed_build.ClosedFile, json.loads((city / "walk" / closed_build.FILE).read_text(encoding="utf-8")))


def write(path: Path, document: Manifest) -> None:
    path.write_text(json.dumps(document, separators=(",", ":"), ensure_ascii=False) + "\n", encoding="utf-8")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out_dir", type=Path)
    parser.add_argument("cities", type=Path, nargs="+", help="each city's data directory")
    args = parser.parse_args()
    # All of it is read and joined first, so that a failure leaves the last merge as it was.
    layers = {
        layer: [upgrade_layer(read(city / layer / "manifest.json"), city / layer) for city in args.cities] for layer in TILED
    }
    manifests = {layer: merge_manifests([manifest for manifest, _ in cities]) for layer, cities in layers.items()}
    merged = merge_decks([read_city(city / "decks" / "decks.json") for city in args.cities])
    closed = json.dumps(closed_build.join_files(read_closed(city) for city in args.cities), separators=(",", ":")) + "\n"
    # The app asks for them by this, and one from before them never does.
    manifests["walk"]["closed"] = hashlib.sha256(closed.encode()).hexdigest()[:16]
    for layer, manifest in manifests.items():
        out = args.out_dir / layer
        shutil.rmtree(out, ignore_errors=True)
        out.mkdir(parents=True)
        for city, (city_manifest, upgraded) in zip(args.cities, layers[layer], strict=True):
            for tile in cast(list[dict[str, int]], city_manifest["tiles"]):
                name = f"15/{tile['x']}/{tile['y']}.bin"
                (out / name).parent.mkdir(parents=True, exist_ok=True)
                if name in upgraded:
                    (out / name).write_bytes(upgraded[name])
                else:
                    os.link((city / layer / name).resolve(), out / name)
        write(out / "manifest.json", served_manifest(layer, manifest))
        print(f"{layer}: {len(cast(list[object], manifest['tiles']))} tiles")
    (args.out_dir / "walk" / closed_build.FILE).write_text(closed, encoding="utf-8")
    decks = args.out_dir / "decks"
    shutil.rmtree(decks, ignore_errors=True)
    print(f"decks: {len(merged['decks'])} in {write_tiles(decks, merged)} tiles")


if __name__ == "__main__":
    main()
