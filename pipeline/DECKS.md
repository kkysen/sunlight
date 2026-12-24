# Deck pipeline

Turns the city's outlines of bridges, viaducts, and elevated stations into flat pieces with heights,
which the app casts shade from and sets walks on them by.

## Running it

```sh
cd pipeline
uv run python deck_build.py ../.scratch/decks/raw ../.scratch/terrain/tiles ../.scratch/decks/tiles
uv run python -m unittest deck_test
```

It needs the terrain tiles (`TERRAIN.md`), and the network the first time:
delete `../.scratch/decks/raw` to fetch newer data.
`../.scratch/decks/tiles/decks.json` is what gets served, as `data/decks/decks.json`
(locally, `ln -s ../../.scratch/decks/tiles public/data/decks`),
and published as `decks.tar.gz` on the data release.

## Sources

NYC Open Data, all from the city's planimetric survey:

- **Outlines:** [`r9cu-9r7b`](https://data.cityofnewyork.us/d/r9cu-9r7b), bridges and overpasses of roads, rail, and footpaths.
  Its tunnels (`feat_code` 2310) are left out.
- **Elevated stations:** [`dwer-xbgx`](https://data.cityofnewyork.us/d/dwer-xbgx), `feat_code` 2140.
- **Heights:** [`9uxf-ng6q`](https://data.cityofnewyork.us/d/9uxf-ng6q), `sub_code` 300020:
  the deck's elevation in feet at the start, middle, and end of each bridge, and every 200 feet between.

On 2026-12-24 that was 1,912 outlines, 974 stations, and 11,433 heights.
The build stops if it gets far fewer.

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

An outline with no heights is guessed to be 6 m over the lowest ground under it,
or level with the highest ground at its edge, whichever is higher.
That is most footbridges: 337 of 376.

## Format

`decks.json` is one object:

- `format`: `"decks1"`.
- `source`: the `datasets`, when they were `fetched`, and the `datum` of the elevations (NAVD88, as the terrain's).
- `kinds`: `["road", "rail", "foot"]`.
- `decks`: each `[kind, top, ground, rings]`: an index into `kinds`, the elevation of the surface in meters,
  the median elevation of the ground under it (0 over water), and the outline's rings, outer first,
  as `[longitude, latitude]` points without the closing one.

The thickness of a deck isn't in the data; the app assumes it (`src/decks.ts`).
