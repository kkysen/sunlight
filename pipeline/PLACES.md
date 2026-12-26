# Place search

Builds the list of a city's places that the app searches by name, from the OpenStreetMap extract that the walking graph comes from.
The search runs on the device, so what's typed and where it's typed go to no one.

```sh
cd pipeline
uv run python place_build.py ../.scratch/nyc/osm/new-york-latest.osm.pbf ../.scratch/places                             # New York
uv run python place_build.py ../.scratch/philly/osm/pennsylvania-latest.osm.pbf ../.scratch/places --city philly
```

The output directory is the data release's `places.tar.gz`, served as `data/places/`.

## What's in it

Everything with a name inside the city's limits that's a station, a shop, a restaurant, a park, a landmark, an office, a named building, or a neighborhood:
the tags are `KEYS` in `place_build.py`, with the values that aren't places to walk to, such as parking.
Streets and addresses aren't in it.
A place mapped twice, as a point and as an outline, or a station by its parts, is listed once.

## Format

`<city>/<xx>.json` has every place with a word that starts with those two letters or digits,
in its name or its other names (`alt_name`, `short_name`, and the like).
So "reading market" needs one file, `re.json`, for "Reading Terminal Market", or `ma.json`; the app picks the longer word's.
Words are lowercase, without accents, apostrophes, or periods, and are split at anything else that isn't a letter or digit;
`words` in `place_build.py` and `searchWords` in `src/placeSearch.ts` must agree.
Words like "the" and "of" have no files of their own.

Each file has `kinds`, and `places` as rows of:

1. its name,
2. its kind, as an index into `kinds`,
3. its longitude, and 4. its latitude, in hundred-thousandths of a degree (about a meter), each from the row before's,
5. 1 if it has a page on Wikipedia or Wikidata, else 0, so that a landmark can come before a nearer deli named after it, and
6. the words of its other names that aren't in its name, if there are any.

`<city>/manifest.json` lists the files, so the app never asks for one that isn't there, and its hash is the `?v=` of their URLs.

In Philadelphia (2026-12-26): 13,385 places in 534 files, 1.9 MB in all, the largest 76 KB before compression.
