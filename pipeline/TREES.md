# Tree pipeline

Turns NYC Parks' tree inventory, and the trees the 2017 LiDAR shows everywhere else, into small binary tiles of tree crowns,
which the app fetches around a view or a walk to add tree shade to building shade.
It shares the building tiles' tile scheme, coordinate grid, and varints ([`README.md`](README.md)).

## Running it

```sh
cd pipeline
S=../.scratch/trees
uv run python tree_download.py $S/raw                    # about 90 MB of CSV, resumable
uv run python tree_build.py $S/raw $S/street $S/debug    # the inventory's tiles, about 10 s
L=../.scratch/lidar                                      # with the two zips of "Trees from LiDAR" below
uv run python canopy_raster.py $L/TopoBathymetric_Classified_LAZ.zip $L/canopy --workers 4  # 5.8 GB, about 1 h, resumable
uv run python canopy_cover.py $L/Land_Cover.zip $L/cover          # 0.5 GB, about 7 min
uv run python canopy_crowns.py $L/canopy $L/cover $L/crowns       # about 11 min
uv run python canopy_merge.py $S/street $L/crowns ../.scratch/buildings/tiles $S/tiles $S/debug  # the served tiles, about 3 min
uv run python -m unittest tree_test canopy_test          # crown model, format round trip, and crown splitting
uv run python measure.py $S/tiles                        # raw and gzip sizes
tar -czf $S/tree-tiles.tar.gz -C $S/tiles .              # the data release's `tree-tiles.tar.gz`
```

## Source

NYC Open Data, "Forestry Tree Points", dataset ID `hn5i-inap`
(<https://data.cityofnewyork.us/d/hn5i-inap>),
NYC Parks' live inventory from its Forestry Management System, updated every two weeks.
It replaced the 2015 Street Tree Census (`uvpi-gqnh`) as the current record,
and has every tree's trunk diameter at breast height (`dbh`, inches), species (`genusspecies`), and location.
Besides street trees it has some park trees:
in its companion dataset, Forestry Planting Spaces (`82zj-84is`),
214,126 planting spaces are in parks (`pssite` "Park") and 914,806 on streets.
Those come in the same rows at no extra cost, so they're kept.

`tree_download.py` fetches only standing trees:
`tpstructure` "Full" (not stumps, shafts, or retired trees) and `tpcondition` not "Dead".
On 2026-11-28 that was 886,858 of 1,127,121 rows.
`tree_build.py` then drops 62 rows with no DBH, 607 with a DBH of zero,
and 30 over 100 inches (entry errors such as 830 and 2,427), keeping 886,159 trees.

## Crowns

`tree_crown.py` gives each tree an ellipsoidal crown (a radius, a base height, and a top height)
from its DBH and species, with the USDA Forest Service's Urban Tree Database equations
for its Northeast region, measured on street trees in Queens
(McPherson, van Doorn, and Peper 2016, PSW-GTR-253, <https://doi.org/10.2737/RDS-2016-0005>).
The module's docstring has the details: 21 species with their own equations,
genus fallbacks, a pooled fit for everything else (158,171 trees, 18%),
and which genera are evergreen (19,608 trees).
A median tree's crown is 3.5 m in radius and its top 9.1 m up;
the largest are 16.5 m and 34.2 m.

## Trees from LiDAR

The inventory has few of the trees in parks, and none in backyards or on campuses.
Those come from the LiDAR the terrain is made from ([`TERRAIN.md`](TERRAIN.md)), flown in May 2017 with leaves about half out:

- the classified point cloud, `TopoBathymetric_Classified_LAZ.zip` (109 GB, NYC Open Data `7sc8-jtbz`),
  1,894 LAZ tiles of 2,500 by 2,500 ft with about 35 returns per m², read inside the zip,
- the 6 in land cover made from the same flight, `Land_Cover.zip` (1.3 GB, NYC Open Data `he6d-2qns`),
  whose "Tree Canopy" class says what is a tree. The point cloud has no class for vegetation,
  and elevated tracks and scaffolds let pulses through as leaves do.
  It unpacks to 98 GB, so it's streamed, not unpacked.

The steps:

1. **Heights** (`canopy_raster.py`): in cells of 1.5625 ft (0.476 m), the highest return above the ground,
   which is the mean ground return of each cell, filled from the nearest one, from 2 to 45 m.
2. **Mask** (`canopy_cover.py`): the canopy class at each cell's middle.
3. **Crowns** (`canopy_crowns.py`): a crown's top is the highest point within 2 m plus 0.12 m per meter of its height,
   and a watershed gives each canopy cell to a top.
   A crown becomes an ellipsoid of the same area at the middle of its cells,
   from the height a tenth of its returns are below up to its highest cell.
   Strips under 2.4 m wide are taken out first, if they stand alone or over 5 m above what's beside them: twigs, and walls seen past a tree's edge.
   Crowns under 3 m high or 7 m² are left out.
   Tiles are split with 19 m of their neighbors around them, and each keeps the crowns whose middle it holds.
4. **Merge** (`canopy_merge.py`): crowns the inventory already has are left out
   (an inventoried trunk is within their radius, or all but at most a quarter of their width is inside an inventoried tree's crown),
   and those over 41 m, about the height of the city's tallest known tree, or in a building's footprint.

Of 2,854,699 crowns, 683,092 are in the inventory, 53,942 in buildings, and 431 too tall, which adds 2,117,234 trees.
The crowns cover 164 km², and the land cover's canopy 173 km².

**Check:** Central Park gets 20,984 crowns, where the Central Park Conservancy says it has 18,000 trees;
Ma et al. 2023 (<https://doi.org/10.1038/s41597-023-02000-w>) segmented 58,784 there from older LiDAR.
Morningside Park gets 1,065 (Ma et al.: 2,668).
Large crowns are sometimes split in two, which hardly changes their shade.

**Limits:** an inventoried tree keeps its crown from its trunk's diameter even where the LiDAR's is larger;
all others are taken as deciduous, since nothing here tells an evergreen,
and trees cut down or planted since 2017 are wrong unless the inventory has them.

## Tiles

Zoom-15 tiles at `tiles/15/<x>/<y>.bin`, each tree in the tile holding its trunk,
Morton-ordered by trunk position.

### Tile format (`SLT2`)

The 4 ASCII bytes `SLT2`, then varints and svarints as in `SLB2`, also in columns:

```
"SLT2"
z                 varint, always 15
x                 varint, the tile column
y                 varint, the tile row
treeCount         varint
then, each with one value per tree:
dx[]              svarints, the trunk's cell as a delta from the last tree's
dy[]              svarints
radiusDm[]        varints, crown radius in decimeters (>= 1)
baseDm[]          varints, crown base above the ground, in decimeters
crownDm[]         varints, crown's vertical extent (top minus base), in decimeters (>= 1)
kind[]            varints: 0 deciduous, 1 evergreen
```

A trunk is stored as the cell it's in, of 16 by 16 grid units (23 cm in NYC), since it's only known to within a meter or so.
The first delta is from cell (0, 0), at the tile's northwest corner.
A trunk in cell `(cx, cy)` is read as in the cell's middle, `(16 * cx + 8, 16 * cy + 8)` in tile-local grid units,
so it's at most 8 units off each way, and never in another tile than its own.
`treeformat.py`'s `decode_tile` is the reference decoder.
It also reads `SLT1`, of builds before 2026-12-26 (each tree's values together, and trunks to the grid unit),
which `merge_cities.py` re-encodes.

### Manifest

`tiles/manifest.json`, like the buildings':
`format` (`SLT2`), `tileZoom`, `coordZoom`, `source`, `trees` (the total),
`maxTopM` (the tallest treetop, which bounds how far a tree's shadow reaches),
`maxRadiusM`, and `tiles[]`, each with `x`, `y`, `trees`, `bytes`,
and content bounds (`minX`, `minY`, `maxX`, `maxY`, tile-local grid units) covering every crown, not just the trunks.
It's served in columns (`README.md`, "Served manifest").

## Size

On the 2026-12-23 build, re-encoded as `SLT2`: 1,116 tiles, 20.0 MB (15.0 MB gzipped), about 7 bytes per tree;
the median tile is 18 KB (13 KB gzipped) and the largest 78 KB (55 KB gzipped).
The coarser grid and the columns took 28% off the gzipped tiles of `SLT1`.
The inventory alone was 1,007 tiles and 7.2 MB in `SLT1`.
