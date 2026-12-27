# Deck pipeline

Turns the city's outlines of bridges, viaducts, and elevated stations into flat pieces with heights,
which the app casts shade from and sets walks on them by.

## Running it

```sh
cd pipeline
uv run python nyc_deck_lidar.py ../.scratch/decks/raw ../.scratch/lidar/decks  # resumable
uv run python deck_build.py ../.scratch/decks/raw ../.scratch/terrain/tiles ../.scratch/lidar/decks ../.scratch/nyc/walk ../.scratch/decks/tiles
uv run python deckformat.py ../.scratch/decks/tiles/decks.json ../.scratch/decks/tiles
uv run python -m unittest deck_test deckformat_test bridge_structure_test nyc_deck_lidar_test
```

It needs the terrain tiles (`TERRAIN.md`), the walking graph (`WALK.md`), and the network the first time:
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

## Walkways and what's over them

The survey has one height across a bridge's whole width, but the walkways of big bridges are meters above or below their roads,
and shaded by towers, trusses, and higher decks.
So for each bridge with at least 100 m of a mapped walkway on it, `bridge_structure.py` takes from the LiDAR:

- **The walkways' heights:** the lowest half meter near each point along them with at least 30% of the returns that the fullest has, within 7 m of the surveyed height.
  They are pieces of the kind `foot`, cut out of a road's at their level, and the road within 20 m of them is no higher than they are.
- **Beams:** all the returns 2.2 m or more over the walkway and within 60 m of it, those labeled as noise too, since much of the towers and trusses is.
  They are put into 2 m blocks, turned to run along the bridge, and a block counts when 15% of its half-meter parts have two returns.
  Blocks that touch and have the same bottom and top are one piece, of the kind `beam`.
  The lowest 4 m of a tower is its own piece, since the app doesn't shade what's over a beam's bottom, and a walkway can climb past it.

Outlines that overlap, where a bridge meets its approaches or has two levels, are done as one bridge.
Of 144 such bridges on 2026-12-27, 102 had LiDAR saved, from an earlier run that read whole tiles:
`nyc_deck_lidar.py` now reads only those with footbridges, so without those files the rest have only surveyed heights.

On 12 big bridges, at 9 times over the year, the shade on the walkways was compared with following rays through the LiDAR's own returns.
The average error went from 29% to 8% on the Queensboro Bridge, 30% to 9% on the Manhattan, 24% to 11% on the Marine Parkway,
20% to 12% on the Triborough, and 22% to 14% on the Henry Hudson.
On the Williamsburg, whose open trusses' stripes of shade blocks can't follow, it only went from 35% to 31%,
but the share of the walkway in the shade went from 11% to 32%, on average, where the returns had 35%.
The Macombs Dam and Brooklyn Bridges still have about half of their shade or less.

## City format

Each city's `decks.json`, from `deck_build.py` or `philly_decks.py`, is one object. It isn't served:

- `format`: `"decks1"`.
- `source`: the `datasets`, when they were `fetched`, and the `datum` of the elevations (NAVD88, as the terrain's).
- `kinds`: `["road", "rail", "foot", "beam"]`, or the first of them, for a city built before the last were added.
- `decks`: each `[kind, top, ground, rings]`, and for a beam also `bottom`, its underside's elevation: an index into `kinds`, the elevation of the surface in meters,
  the median elevation of the ground under it (0 over water; at one point, for a walkway's piece or a beam), and the outline's rings, outer first,
  as `[longitude, latitude]` points without the closing one.

The thickness of a deck other than a beam isn't in the data; the app assumes it (`src/decks.ts`).

## Tile format

`deckformat.py` writes the served files. All are JSON, and nothing is lost from `decks.json`.

Each deck is in the file of the zoom-12 Web Mercator tile holding the center of its box, `12/<x>/<y>.json`,
in the order of `decks.json`, so a deck can reach past its tile:

- `format`: `"decks3"`.
- `x`, `y`: the tile.
- `decks`: each `[kind, top, ground, rings]`, or `[kind, top, ground, rings, bottom]` for a beam, all integers: the elevation of the surface and of a beam's underside in half meters, and of the ground in tenths.
  A ring is one flat array, `[dlon, dlat, dlon, dlat, ...]`, in millionths of a degree,
  each point from the one before it in the file, whichever ring or deck that was in, and the first from 0, 0.

`index.json` lists them:

- `format`: `"decks3"`.
- `source` and `kinds`: as in `decks.json`; for several cities, `source` is `{"cities": [...]}`.
- `sha256`: of all the tiles' bytes, one after another,
  so that the index changes whenever a tile does: a hash of it is the version in the tiles' URLs.
- `tiles`: sorted by `x`, then `y`, each with its `x` and `y`,
  the `west`, `south`, `east`, and `north` of its decks' outer rings in degrees, its highest top `maxTopM` in meters,
  how many `decks` it has, and its `bytes`.
  The app checks a tile against these, and doesn't use one of another release.

On 2026-12-27, New York and Philadelphia's 39,591 decks were 44 tiles of 2.3 MB, 694 KB gzipped with the index, the largest tile 111 KB gzipped,
and the index 1.7 KB gzipped.
