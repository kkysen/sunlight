"""Build the search of a city's street addresses from the points that `address_download.py` gets.

The app searches on the device, as it does for places (`place_build.py`), and downloads only the part that a query needs:
a street is in the file of the first three letters of each of its telling words, or of a whole number, `<out_dir>/<city>-addresses/<key>.json`.
`manifest.json` beside them lists the files there are. See `PLACES.md`.
"""

import argparse
import csv
import json
import re
import shutil
from collections import defaultdict
from datetime import UTC, datetime
from pathlib import Path
from typing import TypedDict, cast

from place_build import DEGREE_UNITS, words

FORMAT = "addresses1"
KEY_LETTERS = 3
# The most numbers that one building's range stands for. A longer one is a mistake.
MAX_RANGE = 100
SOURCES = {
    "nyc": ("NYC Open Data AddressPoint (uf93-f8nk)", "https://data.cityofnewyork.us/d/uf93-f8nk"),
    "philly": (
        "City of Philadelphia AIS_Address_Points",
        "https://services.arcgis.com/fLeGjb7u4uXqeF9q/arcgis/rest/services/AIS_Address_Points/FeatureServer",
    ),
    "dc": ("DC Address Points", "https://opendata.dc.gov/datasets/aa514416aaf74fdc94748f1e56e7cc8a"),
}
# Other names that people know a street by, by its area and name.
ALSO = {
    ("Manhattan", "AVE OF THE AMERICAS"): "6 AVE",
    ("Manhattan", "LENOX AVE"): "MALCOLM X BLVD",
    ("Manhattan", "DR M L KING JR BLVD"): "MARTIN LUTHER KING JR BLVD",
    ("Manhattan", "PENN PLZ"): "PENNSYLVANIA PLZ",
    ("", "JOHN F KENNEDY BLVD"): "JFK BLVD",
}


class StreetWords(TypedDict):
    types: dict[str, str]
    directions: dict[str, str]
    others: dict[str, str]
    # Starts of names that are written with a space or without: Mac Dougal is MacDougal.
    joined: list[str]


# Shared with `src/addressSearch.ts`.
WORDS = cast(StreetWords, json.loads((Path(__file__).parent.parent / "src/streetWords.json").read_text()))
LONG = WORDS["types"] | WORDS["directions"] | WORDS["others"]
COMMON = {*WORDS["types"].values(), *WORDS["directions"].values()}

type Street = tuple[str, str, str]
type Point = tuple[int, int]


def street_words(street: str) -> list[str]:
    """A street's words, spelled out, as `streetWords` in `src/addressSearch.ts` has them: "E 5TH ST" is east, 5, street."""
    found = [re.sub(r"^(\d+)(st|nd|rd|th)$", r"\1", word) for word in words(street)]
    result: list[str] = []
    for i, word in enumerate(found):
        following = found[i + 1] if i + 1 < len(found) else None
        if result and result[-1] in WORDS["joined"] and LONG.get(word, word) not in COMMON:
            result[-1] += word
        elif word == "st" and following is not None and LONG.get(following, following) not in COMMON:
            result.append("saint")
        else:
            result.append(LONG.get(word, word))
    return result


def keys(spelled: list[str]) -> set[str]:
    telling = [word for word in spelled if word not in COMMON] or spelled
    return {word if word.isdigit() else word[:KEY_LETTERS] for word in telling}


def ordinal(number: str) -> str:
    ending = "th" if number[-2:] in ("11", "12", "13") else {"1": "st", "2": "nd", "3": "rd"}.get(number[-1], "th")
    return number + ending


def shown(street: str) -> str:
    """A street's name as people write it: "BCH 85 ST" is "Beach 85th St"."""
    parts = []
    for word in street.split():
        if word.isdigit():
            parts.append(ordinal(word))
        elif re.match(r"\d", word):
            parts.append(word.lower())
        elif word in ("NE", "NW", "SE", "SW"):
            parts.append(word)
        elif word in ("OF", "THE") and parts:
            parts.append(word.lower())
        else:
            parts.append("Beach" if word == "BCH" else re.sub(r"[A-Z]+", lambda m: m[0].capitalize(), word))
    return re.sub(r"\bMc ", "Mc", " ".join(parts))


def numbers(number: str, suffix: str, high: str) -> list[str]:
    """The house numbers that a row stands for: all on its side of the street from its first to its last, if it has several."""
    if suffix != "" and not re.fullmatch(r"[A-Z]", suffix):
        # Halves, rears, and garages are beside the number without one.
        return []
    if number in ("", "0"):
        return []
    result = [number + suffix]
    low_parts, high_parts = number.split("-"), high.split("-")
    if suffix == "" and low_parts[:-1] == high_parts[:-1] and low_parts[-1].isdigit() and high_parts[-1].isdigit():
        low, last = int(low_parts[-1]), int(high_parts[-1])
        if low < last <= low + MAX_RANGE:
            width = len(low_parts[-1]) if len(low_parts) > 1 else 0
            result += ["-".join([*low_parts[:-1], str(n).zfill(width)]) for n in range(low + 2, last + 1, 2)]
    return result


def read(directory: Path) -> dict[Street, dict[str, Point]]:
    streets: dict[Street, dict[str, Point]] = defaultdict(dict)
    ranged: list[tuple[Street, str, Point]] = []
    for path in sorted(directory.glob("*.csv")):
        with path.open(newline="") as file:
            for row in csv.DictReader(file):
                if row["lng"] == "" or not words(row["street"]):
                    continue
                street = (" ".join(row["street"].split()), row["area"], row["zip"])
                point = (round(float(row["lng"]) * DEGREE_UNITS), round(float(row["lat"]) * DEGREE_UNITS))
                for i, number in enumerate(numbers(row["number"], row["suffix"], row["high"])):
                    if i == 0:
                        streets[street].setdefault(number, point)
                    else:
                        ranged.append((street, number, point))
    # A number's own point is better than that of a range with it.
    for street, number, point in ranged:
        streets[street].setdefault(number, point)
    return streets


def order(number: str) -> tuple[list[int], str]:
    return [int(digits) for digits in re.findall(r"\d+", number)], number


def write(streets: dict[Street, dict[str, Point]], out_dir: Path, source: dict[str, str]) -> dict[str, int]:
    """Write the files, and return the size of each."""
    files: dict[str, list[list[object]]] = defaultdict(list)
    for (name, area, code), points in sorted(streets.items()):
        ordered = sorted(points, key=order)
        steps: list[int] = []
        x = y = 0
        for number in ordered:
            lng, lat = points[number]
            steps += [lng - x, lat - y]
            x, y = lng, lat
        also = ALSO.get((area, name))
        row = [shown(name), area, code, " ".join(ordered), steps, *([shown(also)] if also else [])]
        for key in keys(street_words(name)) | (keys(street_words(also)) if also else set()):
            files[key].append(row)
    shutil.rmtree(out_dir, ignore_errors=True)
    out_dir.mkdir(parents=True)
    sizes = {}
    for key, rows in files.items():
        text = json.dumps({"format": FORMAT, "streets": rows}, ensure_ascii=False, separators=(",", ":"))
        (out_dir / f"{key}.json").write_text(text, encoding="utf-8")
        sizes[key] = len(text)
    manifest = {"format": FORMAT, "source": source, "addresses": sum(map(len, streets.values())), "files": sorted(files)}
    (out_dir / "manifest.json").write_text(json.dumps(manifest, separators=(",", ":")) + "\n", encoding="utf-8")
    return sizes


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("city", choices=sorted(SOURCES))
    parser.add_argument("points", type=Path, help="the directory that `address_download.py` wrote")
    parser.add_argument("out_dir", type=Path, help="the directory of `place_build.py`'s cities")
    args = parser.parse_args()
    streets = {street: points for street, points in read(args.points).items() if points}
    data, url = SOURCES[args.city]
    source = {"data": data, "url": url, "built": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")}
    sizes = write(streets, args.out_dir / f"{args.city}-addresses", source)
    largest = sorted(sizes, key=lambda key: -sizes[key])[:6]
    print(f"{sum(map(len, streets.values()))} addresses on {len(streets)} streets by zip code, in {len(sizes)} files, "
          f"{sum(sizes.values()) / 1e6:.1f} MB; largest: {[(key, sizes[key] // 1000) for key in largest]} KB")


if __name__ == "__main__":
    main()
