# Place search

Builds the list of a city's places that the app searches by name, from the OpenStreetMap extract that the walking graph comes from.
The search runs on the device, so what's typed and where it's typed go to no one.

```sh
cd pipeline
uv run python place_build.py ../.scratch/nyc/osm/new-york-latest.osm.pbf ../.scratch/places                             # New York
uv run python place_build.py ../.scratch/philly/osm/pennsylvania-latest.osm.pbf ../.scratch/places --city philly
uv run python place_build.py ../.scratch/dc/dc.osm.pbf ../.scratch/places --city dc
```

The output directory is the data release's `places.tar.gz`, served as `data/places/`.

## What's in it

Everything with a name inside the city's limits that's a station, a shop, a restaurant, a park, a landmark, an office, a named building, or a neighborhood:
the tags are `KEYS` in `place_build.py`, with the values that aren't places to walk to, such as parking.
Streets aren't in it, and addresses are on their own (see "Addresses").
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
2. its kind, as an index into `kinds`: `rail:` and its railways for a commuter or intercity station, such as `rail:LIRR`,
3. its longitude, and 4. its latitude, in hundred-thousandths of a degree (about a meter), each from the row before's,
5. 1 if it has a page on Wikipedia or Wikidata, else 0, so that a landmark can come before a nearer deli named after it, and
6. the words of its other names that aren't in its name, if there are any.

`<city>/manifest.json` lists the files, so the app never asks for one that isn't there, and its hash is the `?v=` of their URLs.

In Philadelphia (2026-12-26): 13,385 places in 534 files, 1.9 MB in all, the largest 76 KB before compression.
In Washington (2026-12-27): 11,752 places in 485 files, 1.5 MB in all, the largest 50 KB.

## Addresses

```sh
cd pipeline
uv run python address_download.py nyc ../.scratch/addresses/nyc
uv run python address_download.py philly ../.scratch/addresses/philly
uv run python address_download.py dc ../.scratch/addresses/dc
uv run python address_build.py nyc ../.scratch/addresses/nyc ../.scratch/places
uv run python address_build.py philly ../.scratch/addresses/philly ../.scratch/places
uv run python address_build.py dc ../.scratch/addresses/dc ../.scratch/places
```

New York's are its [AddressPoint](https://data.cityofnewyork.us/d/uf93-f8nk) points,
Philadelphia's are its [AIS_Address_Points](https://services.arcgis.com/fLeGjb7u4uXqeF9q/arcgis/rest/services/AIS_Address_Points/FeatureServer),
and Washington's are its [Address Points](https://opendata.dc.gov/datasets/aa514416aaf74fdc94748f1e56e7cc8a).
They go beside the places, in `<city>-addresses/`, and in the same `places.tar.gz`.

- A building with a range of numbers, such as 750 to 754, is listed under each number on its side of the street,
  unless that number has a point of its own.
- Halves, rears, and garages are left out, as are Philadelphia's apartments, which are at their building's address.
- Street words are spelled out before they're compared, by the table that the app has too, `src/streetWords.json`:
  "E 5TH ST" is east, 5, and street, and Washington's "NW" is one word, "northwest". `street_words` in `address_build.py` and `streetWords` in `src/addressSearch.ts` must agree.

`<key>.json` has every street with a word that starts with those three letters, or that is that whole number:
"5th Ave" is in `5.json`. Words that many streets have, such as "west" and "avenue", have files only for streets with no others, such as Avenue N.
Each file has `streets`, one for each zip code that a street is in, as rows of:

1. its name, as it's shown,
2. its borough, or nothing in Philadelphia and Washington,
3. its zip code,
4. its house numbers, in order, with spaces between,
5. their longitudes and latitudes in turn, in hundred-thousandths of a degree, each from the number before's, and
6. another name that people know it by, if it has one in `ALSO`, such as 6th Ave for the Avenue of the Americas.
