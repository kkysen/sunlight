# Deck pipeline

Turns the city's outlines of bridges, viaducts, and elevated stations into flat pieces with heights,
which the app casts shade from and sets walks on them by.

## Running it

```sh
cd pipeline
uv run python nyc_deck_lidar.py ../.scratch/decks/raw ../.scratch/lidar/decks  # resumable
uv run python deck_build.py ../.scratch/decks/raw ../.scratch/terrain/tiles ../.scratch/lidar/decks ../.scratch/decks/tiles
uv run python deckformat.py ../.scratch/decks/tiles/decks.json ../.scratch/decks/tiles
uv run python -m unittest deck_test deckformat_test nyc_deck_lidar_test
```

It needs the terrain tiles (`TERRAIN.md`), and the network the first time:
delete `../.scratch/decks/raw` to fetch newer data.
`deck_build.py` writes one `decks.json` for the city, and `deckformat.py` cuts it into the tiles that get served, as `data/decks/`
(locally, `ln -s ../../.scratch/decks/tiles public/data/decks`).
For all the cities, `merge_cities.py` does that from each one's `decks.json` instead (`PHILLY.md`),
and its `decks/` is published as `decks.tar.gz` on the data release.

## Sources

NYC Open Data, all from the city's planimetric survey:

- **Outlines:** [`r9cu-9r7b`](https://data.cityofnewyork.us/d/r9cu-9r7b), bridges and overpasses of roads, rail, and footpaths.
  Its tunnels (`feat_code` 2310) are left out.
- **Elevated stations:** [`dwer-xbgx`](https://data.cityofnewyork.us/d/dwer-xbgx), `feat_code` 2140.
- **Heights:** [`9uxf-ng6q`](https://data.cityofnewyork.us/d/9uxf-ng6q), `sub_code` 300020:
  the deck's elevation in feet at the start, middle, and end of each bridge, and every 200 feet between.

On 2026-12-24 that was 1,912 outlines, 974 stations, and 11,433 heights.
The build stops if it gets far fewer.

Few footbridges have heights there, so those of the rest come from the city's 2017 LiDAR
([`7sc8-jtbz`](https://data.cityofnewyork.us/d/7sc8-jtbz)), which labels the returns on bridges' decks (class 17).
`nyc_deck_lidar.py` reads only the tiles with such a footbridge, 230 of 1,894,
and in them only the chunks of 50,000 returns from when the flight that saw each part of it best passed,
by the time and place of each chunk's first return, and from another flight if that one labeled too little of it.
On 60 tiles that was 5% of their bytes, in 21 to 33 seconds, nearly all of it the download.
Of 77 bridges, 75 had a height within 0.2 m of the one from the whole tile;
the other two are of 5 squares or fewer, one 0.3 m off and one 3.7 m.

Against OpenStreetMap, the outlines cover 97% of the length of elevated track and 92% of road bridges.
Most of the rest looks to be outside the city or at ground level.

## Method

1. Each height goes to the outline it's on (within 2 m).
   Where bridges cross, it goes to the one whose other heights are nearest to it in elevation.
2. Each outline is cut into 8 m squares, and each square takes the height of its nearest three points,
   weighted by the inverse square of their distance.
   A station has no heights, so it takes those of the tracks within 250 m.
3. Squares less than 3 m over the ground are dropped: nobody walks under them.
4. Squares of the same height, to 0.5 m, are joined again.

Where the ground isn't known, past the city's edge, it's taken to be water, at 0 m,
except under a footbridge, where it's the nearest that is known.

An outline with no heights, from the survey or the LiDAR, is guessed to be 6 m over the lowest ground under it,
or level with the highest ground at its edge, whichever is higher.
On 2026-12-26 that was 72 of the 376 footbridges, where the LiDAR has none labeled as a bridge;
265 had heights from the LiDAR and 39 from the survey.

## City format

Each city's `decks.json`, from `deck_build.py` or `philly_decks.py`, is one object. It isn't served:

- `format`: `"decks1"`.
- `source`: the `datasets`, when they were `fetched`, and the `datum` of the elevations (NAVD88, as the terrain's).
- `kinds`: `["road", "rail", "foot"]`.
- `decks`: each `[kind, top, ground, rings]`: an index into `kinds`, the elevation of the surface in meters,
  the median elevation of the ground under it (0 over water), and the outline's rings, outer first,
  as `[longitude, latitude]` points without the closing one.

The thickness of a deck isn't in the data; the app assumes it (`src/decks.ts`).

## Tile format

`deckformat.py` writes the served files. All are JSON, and nothing is lost from `decks.json`.

Each deck is in the file of the zoom-12 Web Mercator tile holding the center of its box, `12/<x>/<y>.json`,
in the order of `decks.json`, so a deck can reach past its tile:

- `format`: `"decks2"`.
- `x`, `y`: the tile.
- `decks`: each `[kind, top, ground, rings]`, all integers: the elevation of the surface in half meters, and of the ground in tenths.
  A ring is one flat array, `[dlon, dlat, dlon, dlat, ...]`, in millionths of a degree,
  each point from the one before it in the file, whichever ring or deck that was in, and the first from 0, 0.

`index.json` lists them:

- `format`: `"decks2"`.
- `source` and `kinds`: as in `decks.json`; for several cities, `source` is `{"cities": [...]}`.
- `sha256`: of all the tiles' bytes, one after another,
  so that the index changes whenever a tile does: a hash of it is the version in the tiles' URLs.
- `tiles`: sorted by `x`, then `y`, each with its `x` and `y`,
  the `west`, `south`, `east`, and `north` of its decks' outer rings in degrees, its highest top `maxTopM` in meters,
  how many `decks` it has, and its `bytes`.
  The app checks a tile against these, and doesn't use one of another release.

On 2026-12-26, New York and Philadelphia's 27,659 decks were 44 tiles of 1.6 MB (522 KB gzipped), the largest 50 KB gzipped,
and the index 1.7 KB gzipped. As one file in the city format, they were 761 KB gzipped.
