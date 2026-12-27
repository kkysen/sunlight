# Subway map pipeline

Turns the MTA's subway lines and stations, PATH's, SEPTA Metro's, PATCO's, and Washington Metro's, into `src/subway.geojson` (about 230 kB),
which the app draws when "Transit" is on, at every zoom.
OpenFreeMap's tiles have no subway tracks below zoom 14, and no line colors at any zoom.
The file is committed, since the subway rarely changes, and the service worker precaches it.

## Running it

```sh
cd pipeline
uv run python subway_build.py ../.scratch/subway ../src/subway.geojson   # about 20 seconds
uv run python -m unittest subway_test
```

Delete `lines.json`, `stations.json`, `neighborhoods.json`, `path.json`, `philadelphia.json`, and `washington.json` in `../.scratch/subway` first to download newer data.

## Source

New York State Open Data, published by the MTA:

- "MTA Subway Service Lines", <https://data.ny.gov/d/s692-irgq>
- "MTA Subway Stations", <https://data.ny.gov/d/39hk-dx4f>
- "MTA Colors", <https://data.ny.gov/d/3uhz-sej2>, copied into `COLORS`

Each station's neighborhood comes from New York City's "2020 Neighborhood Tabulation Areas", <https://data.cityofnewyork.us/d/9nt8-h7nd>.

PATH isn't in the MTA's data, so its tracks and stations come from OpenStreetMap, through the Overpass API.
All its services are drawn in one color.

Philadelphia's come from there too: SEPTA Metro's subways, trolleys, and Norristown line, and PATCO,
in the colors OpenStreetMap gives them, one per letter.
Trolleys' stops on the street are left out, as they're on every other corner,
and so are the detours for when their tunnel is closed. Regional Rail isn't drawn, as New York's commuter rail isn't.

So does Washington's Metro, all the way to the ends of its lines in Maryland and Virginia.
Some of its stops have no name there, or a misspelled one, and take the name of the nearest station.

The app already credits OpenStreetMap, and credits the MTA in the map's attribution while the layer is on.

## Method

- Services of one color (such as the A, C, and E) become one line.
- Where another color runs within 30 m for at least 300 m, both use the same path.
  Each has a `slot` (such as -0.5 and 0.5), the number of line widths to shift it sideways,
  so they're drawn side by side at every zoom.
- Paths point northeast, so colors keep their sides from one stretch to the next.
- Lines are simplified to 4 m, and coordinates have 5 decimals.
- `routes` lists a station's daytime routes. Late-night and rush-hour service differs.
  `colors` has the color of each.
- `area` is the neighborhood and borough that a station in New York is in, or the nearest within 500 m,
  so that search can tell the six named 86 St apart.
