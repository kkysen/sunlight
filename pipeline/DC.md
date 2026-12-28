# Washington, DC pipeline

Builds DC's data in the same formats as New York's, as `PHILLY.md` does Philadelphia's,
then joins all the cities into the one map that's served.

## Running it

```sh
cd pipeline
S=../.scratch/dc
uv run python dc_download.py $S/raw            # buildings, trees, roads, sidewalks, bridge outlines, and the city limits, in 3 minutes

# LiDAR: canopy, and the returns off bridges. Reads 3.5 GB, in 3 minutes at 100 Mbit/s or more
uv run python copc_lidar.py $S/raw $S/lidar --city dc --workers 6
# The buildings and trees around the Capitol, the White House, and the Naval Observatory, in 25 seconds
uv run python dc_guarded.py $S/raw $S/lidar

# Buildings and street trees
uv run python build_tiles.py $S/raw/buildings $S/data/buildings $S/debug/buildings --city dc
uv run python tree_build.py $S/raw/trees $S/street-trees $S/debug/trees --city dc

# Walking graph, from Geofabrik's extract
curl -L -o $S/dc.osm.pbf https://download.geofabrik.de/north-america/us/district-of-columbia-latest.osm.pbf
uv run python walk_build.py $S/dc.osm.pbf $S/data/walk $S/debug/walk --city dc --curbs $S/raw/curbs --sidewalks $S/raw/sidewalks
uv run python closed_build.py $S/dc.osm.pbf $S/data/walk --city dc

# Terrain, about 1 GB
uv run python terrain_download.py $S/terrain-raw \
  $S/data/buildings/manifest.json $S/data/walk/manifest.json $S/street-trees/manifest.json --city dc
uv run python terrain_build.py $S/terrain-raw $S/data/terrain $S/debug/terrain --city dc

# Trees from the LiDAR, and bridges' decks
uv run python canopy_crowns.py $S/lidar/canopy $S/lidar/cover $S/lidar/crowns --city dc
uv run python canopy_merge.py $S/street-trees $S/lidar/crowns $S/data/buildings $S/data/trees $S/debug/trees --city dc
uv run python city_decks.py $S/raw $S/lidar $S/data/terrain $S/data/decks --city dc

# Search
uv run python place_build.py $S/dc.osm.pbf $S/places --city dc
uv run python address_download.py dc $S/addresses
uv run python address_build.py dc $S/addresses $S/places
```

Then `merge_cities.py`, as in `PHILLY.md`, with `$S/data` as one more city.

## Sources

All from the city, under CC BY 4.0 or CC0, unless it says otherwise. The counts are from 2026-12-27.

- **Buildings:** "3D Buildings 2024 Maximum Height", 164,957 footprints of 2023 with heights from the LiDAR of March 2024.
  `MEDIAN_Z` is close to the main roof's height; `MAX_Z` includes spires and penthouses, and stands in where the median is missing.
  About 5% have neither, so those get the height in their middle from `nDSM_2024`, a raster of the same LiDAR.
- **Street trees:** "Urban Forestry Street Trees", those that are planted, about 199,000.
  Trunks are in inches, and names are scientific, so the crowns come from the same equations (`TREES.md`).
- **Bridges:** "Bridge and Tunnel Entrances 2023", codes 1500 (bridge) and 1530 (foot), 328 outlines.
  It has one code for roads and railways, and leaves out many footbridges, which come from OpenStreetMap.
- **Walking paths:** OpenStreetMap (`WALK.md`), clipped to relation 162069.
- **Sidewalks** that OpenStreetMap doesn't have: from "Roads 2023" and "Sidewalks 2023", as in New York (`WALK.md`).
- **Terrain:** "2024 LiDAR - Hydro Enforced DTM", 1 m pixels, in meters above NAVD88.
- **Point cloud:** the city's 2020 LiDAR, in [NOAA's copy](https://noaa-nos-coastal-lidar-pds.s3.amazonaws.com/laz/geoid18/9492/index.html), about 8 returns per m².
- **Around the Capitol, the White House, and the Naval Observatory:** the federal LiDAR of 2014, in
  [NOAA's copy](https://noaa-nos-coastal-lidar-pds.s3.amazonaws.com/laz/geoid18/4990/index.html) (see "Guarded places").
- **Addresses:** "Address Points", 142,999 active.
- **Metro:** OpenStreetMap (`SUBWAY.md`).

## Trees from LiDAR

As in `TREES.md`, but the survey labels vegetation, so there's no land cover to read:
a tree is what's labeled as medium or high vegetation, more than 2 m over the ground.

Of the city's surveys, this one was flown in June.
The one of January 2022 (NOAA 9837) is newer,
but on a square that both cover, it finds 26% of the ground under trees, where this one finds 48%.
So a tree cut down since 2020 is still here.

The whole survey is 9.5 GB. `copc_lidar.py` reads about a third of that:

- only the position, height, and label of each return, which come first in each compressed part,
- nothing finer than about 0.7 m between returns, which changes at most 2% of the ground under crowns,
- and in closed woods, nothing finer than about 1.4 m, since they're shady however finely they're read, except around bridges.

Trees over 41 m are common in Rock Creek Park, so the limit is 45 m here, not New York's 41 m (`cities.py`).

## Guarded places

The city's LiDAR of 2020, 2022, and 2024 has only bare ground within a block around the White House,
a larger area around the Capitol, and a circle around the Naval Observatory,
so its buildings there have heights of about 0, and there are no trees.
`dc_guarded.py` fills those in from the federal survey of 2014, which has them:

- 270 buildings, by the median height in their footprint. In the footprints of the 63 that it leaves, little or nothing stood then.
- The canopy, from the returns that stand over the ground outside the buildings, since that survey doesn't label trees.
  So they're as they stood in 2014.

A building has one height, so elsewhere a dome isn't on its building, and the Capitol itself is a flat 21 m.
Its dome is 87 m high, and shades the lawns and drives around it, so `dc_guarded.py` adds it from the same survey:
a stack of 15 buildings, one inside another, each as wide as the dome is at its height (`page-dome.csv`).
