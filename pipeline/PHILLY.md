# Philadelphia pipeline

Builds Philadelphia's data in the same formats as New York's,
then joins all the cities into the one map that's served.
The cities' tiles are on the same worldwide grid, so joining them is putting them side by side:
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
uv run python closed_build.py $S/osm/pennsylvania-latest.osm.pbf $S/data/walk --city philly

# Terrain, from the elevation model's 963 squares (1.1 GB), downloaded into $S/dem
uv run python philly_terrain.py $S/dem $S/terrain-raw \
  $S/data/buildings/manifest.json $S/data/walk/manifest.json $S/street-trees/manifest.json
uv run python terrain_build.py $S/terrain-raw $S/data/terrain $S/debug/terrain --city philly

# LiDAR: canopy, and the returns off bridges. Reads about 10 GB, at 750 MB of memory a worker
uv run python copc_lidar.py $S/raw $S/lidar --city philly --cover $S/lc/cover.tif --download-only
uv run python copc_lidar.py $S/raw $S/lidar --city philly --cover $S/lc/cover.tif --workers 6
uv run python canopy_crowns.py $S/lidar/canopy $S/lidar/cover $S/lidar/crowns --city philly
uv run python canopy_merge.py $S/street-trees $S/lidar/crowns $S/data/buildings $S/data/trees $S/debug/trees --city philly
uv run python city_decks.py $S/raw $S/lidar $S/data/terrain $S/data/decks --city philly

# All the cities; $S/nyc has New York's `buildings/`, `trees/`, `walk/`, `terrain/`, and `decks/`, and `DC.md` builds Washington's
uv run python merge_cities.py $S/merged $S/nyc $S/data ../.scratch/dc/data
```

Each directory in `$S/merged` is one tarball of the data release (`README.md`).
Only this output has the manifests the app reads (`README.md`, "Served manifest"), so a single city goes through it too.
Cities built before `SLB2` and `SLT2` needn't be built again: their tiles are re-encoded here, in about 2 minutes for both.

The land cover is an Esri raster geodatabase, which `rasterio`'s wheels can't read.
A full GDAL (from conda-forge) resamples it once to the LiDAR tiles' cells:

```sh
gdalwarp -r near -tr 1.5625 1.5625 -te 2645000 185000 2755000 310000 \
  -co COMPRESS=LZW -co TILED=YES -co BIGTIFF=YES PPR_LandCover_2018.gdb cover.tif
```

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
- **Point cloud:** the city's 2022 LiDAR, in [NOAA's copy](https://noaa-nos-coastal-lidar-pds.s3.amazonaws.com/laz/geoid18/9848/index.html).
  Cloud-optimized files can be read thinned and in part.
  The city's 2025 flight labels vegetation, but is 390 GB, uncompressed.
- **Land cover:** the city's [2018 raster](https://www.pasda.psu.edu/uci/DataSummary.aspx?dataset=1587), 6 in pixels,
  whose class 1 is tree canopy.

There's no source like New York's for sidewalk sheds.

## Trees from LiDAR

As in `TREES.md`, but from about 8 returns per m² instead of 35, flown in March, before the leaves.
On two tiles, a park and a block of row houses, reading 2 to 3 times as many changed the crowns' total area by 1%.
A tree must be in both the 2018 land cover and the 2022 returns,
so one cut down between them is left out, and so is one planted, unless the inventory has it.

## Decks

As in `DECKS.md`, except for two things.

The survey is from 2015, and covers 85% to 89% of elevated track and highway bridges in OpenStreetMap.
The rest, mostly rebuilt parts of I-95 and newer footbridges,
is drawn from OpenStreetMap's lines at a width guessed from their lanes.

Neither has heights, so those come from the LiDAR:
in each 8 m square of an outline, the most common height among the returns labeled as a bridge's deck (class 17),
or, where few are, among all of them if enough are at one height, unlike a tree's,
then the middle one of the squares within 14 m, so that a train doesn't make a step.
An outline on the ground is left out.
Where bridges cross, both take the height of what the LiDAR sees, the upper one.

To read just the bridges' returns again, 3.5 GB of the point cloud, run `copc_lidar.py --decks-only` into a directory of its own.
