# Philadelphia pipeline

Builds Philadelphia's data in the same formats as New York's,
then joins the two into the one map that's served.
Both cities' tiles are on the same worldwide grid, so joining them is putting them side by side:
the app loads the tiles around what's on screen and never asks which city it's in.

`cities.py` has what differs between the cities.
The shared scripts take `--city philly`, and default to New York.

## Running it

```sh
cd pipeline
S=../.scratch/philly
uv run python philly_download.py $S/raw            # footprints, trees, bridge outlines, and the city limits

# Buildings and street trees
uv run python build_tiles.py $S/raw/buildings $S/data/buildings $S/debug/buildings --city philly
uv run python tree_build.py $S/raw/trees $S/street-trees $S/debug/trees --city philly

# Walking graph, from Geofabrik's Pennsylvania extract
curl -L -o $S/osm/pennsylvania-latest.osm.pbf https://download.geofabrik.de/north-america/us/pennsylvania-latest.osm.pbf
uv run python walk_build.py $S/osm/pennsylvania-latest.osm.pbf $S/data/walk $S/debug/walk --city philly --curbs $S/raw/curbs

# Terrain, from the elevation model's 963 squares (1.1 GB), downloaded into $S/dem
uv run python philly_terrain.py $S/dem $S/terrain-raw \
  $S/data/buildings/manifest.json $S/data/walk/manifest.json $S/street-trees/manifest.json
uv run python terrain_build.py $S/terrain-raw $S/data/terrain $S/debug/terrain --city philly

# Until the LiDAR's trees and decks are built, the street trees alone, and no decks
ln -s ../street-trees $S/data/trees
mkdir $S/data/decks && jq -c '.decks = []' $S/nyc/decks/decks.json > $S/data/decks/decks.json

# Both cities; $S/nyc has New York's `buildings/`, `trees/`, `walk/`, `terrain/`, and `decks/`
uv run python merge_cities.py $S/merged $S/nyc $S/data
```

Each directory in `$S/merged` is one tarball of the data release (`README.md`).

## Sources

- **Buildings:** the city's `LI_BUILDING_FOOTPRINTS`, 546,388 on 2026-12-26.
  `approx_hgt` is the main roof's height; `max_hgt`, the highest point (such as a spire), stands in where it's missing.
  566 have neither and are left out, as are Penn's Landing's two platforms, which are ground, not buildings.
- **Street trees:** the city's `ppr_tree_inventory_2026`, 152,413 trees.
  Its names are New York's in capitals, so the crowns come from the same equations (`TREES.md`).
- **Bridges:** the city's 2015 planimetric survey (`PLANIMETRIC_2015`),
  codes 1200 (road), 1210 (elevated rail), and 1220 (foot), 1,476 outlines.
- **Walking paths:** OpenStreetMap (`WALK.md`), clipped to relation 188022.
- **Sidewalks** that OpenStreetMap doesn't have: from the city's `Curbs_No_Cartways`, 17,355 polygons (`WALK.md`).
- **Terrain:** the city's [2025 LiDAR elevation model](https://www.pasda.psu.edu/uci/DataSummary.aspx?dataset=7161),
  3 ft pixels, in feet above NAVD88.

There's no source like New York's for sidewalk sheds.

The trees in parks and yards, and the decks of bridges and the Market-Frankford Line, are still to come.
