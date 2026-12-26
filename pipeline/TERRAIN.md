# Terrain pipeline

Turns NYC's 2017 LiDAR bare-earth elevation model into small binary tiles of ground elevations,
which the app will fetch around a view or a walk
to stand buildings and trees on their own ground and to find where the terrain itself casts shadows.
It shares the building tiles' tile scheme, coordinate grid, and varints ([`README.md`](README.md)).

## Running it

```sh
cd pipeline
S=../.scratch
uv run python terrain_download.py $S/terrain/raw \
  $S/buildings/tiles/manifest.json $S/trees/tiles/manifest.json $S/walk/tiles/manifest.json
                                                         # 4.9 GB, resumable, about 4 minutes
uv run python terrain_build.py $S/terrain/raw $S/terrain/tiles $S/terrain/debug   # about 13 s
uv run python -m unittest terrain_test                   # format, averaging, and ground truth
uv run python terrain_floor.py $S/walk/tiles $S/terrain/tiles   # the lowest ground a walk stands on
uv run python measure.py $S/terrain/tiles                # raw and gzip sizes
tar -czf $S/terrain/terrain-tiles.tar.gz -C $S/terrain/tiles .   # the data release's `terrain-tiles.tar.gz`
```

`terrain_test.py`'s ground-truth test reads the built tiles from `$SUNLIGHT_TERRAIN_TILES`,
or else `../.scratch/terrain/tiles`, and skips when there are none, as in CI.

## Source

NYC's 2017 topobathymetric LiDAR (NYC Open Data `7sc8-jtbz`, flown May 3 to 17, 2017),
as the bare-earth DEM New York State's ITS hosts as an ArcGIS ImageServer,
`NYC_TopoBathymetric_2017_1_meter`
(<https://elevation.its.ny.gov/arcgis/rest/services/NYC_TopoBathymetric_2017_1_meter/ImageServer>):
1 ft pixels in New York State Plane Long Island (EPSG:2263),
F32 elevations that NYS converted to meters above NAVD88,
the same datum as the building footprints' `ground_elevation`.
Its range is -15.1 m (the East River's bottom, in tile 15/9654/12315: it's topobathymetric)
to 125.7 m (Staten Island's ridge, in tile 15/9637/12333).

The same data is downloadable as 32 GeoTIFF tiles from NYS (17.5 GB),
or as one 15.9 GB GeoTIFF in a 15.6 GB zip from NYC Open Data,
but the ImageServer's `exportImage` resamples and reprojects it to any grid on request,
so the pipeline downloads only what the tiles need, already on their grid.
Its limit is 15,000 by 4,100 pixels per request;
in practice a request for 3,084 by 3,084 F32 pixels (39 MB) fails with an HTML error page,
while 2,056 by 2,056 (17 MB) works.

### Requests

`terrain_download.py` makes one `exportImage` request per tile, with
`bboxSR` and `imageSR` 3857 (Web Mercator, the tiles' own projection, so nothing needs reprojecting later),
`format=bsq`, `pixelType=F32`, and `interpolation=RSP_BilinearInterpolation`.
A `bsq` response is raw: the F32 values, little-endian, row by row from the north,
then a 1-bit mask of valid pixels, most significant bit first, padded to a byte.
That layout isn't documented, so it was checked on a tile straddling the Hudson:
the mask's zeros are exactly the pixels outside the DEM's coverage (New Jersey),
whose values are all exactly 0,
and `terrain_build.py` counts any masked pixel that isn't 0 (`masked_pixels_not_zero` in `stats.json`).
A response that isn't exactly the expected length (the server reports errors as a short body with status 200)
is retried, like a network error, up to 5 times with a growing pause and a 120 s timeout.
At most 4 requests run at once, to be polite to the state's server;
each takes about a second.
Rasters are saved at `raw/15/<x>/<y>.bsq` (4.4 MB each), written to a `.part` file and renamed,
so a rerun skips what's already there.

### Which tiles

Every tile in the building, tree, and walking-graph manifests:
the building tiles' 1,063, 18 more with trees, and 35 more with walkable ways,
all of those at the city's edges (Jamaica Bay, the Hudson, Staten Island's shores, and the Nassau line),
1,116 in all, so terrain exists wherever a walk can go and wherever shadows are computed.
`terrain_download.py` writes the list, and the oversampling factor it used, to `raw/tiles.json` for the build.

## Grid

Each zoom-15 tile is 256 by 256 cells, 256 grid units (zoom 31) on a side,
about 4.8 m at the equator and 3.6 m in NYC,
and stores the elevations at the cells' corners: 257 by 257 samples.
Sample (`row`, `col`) is at world grid position
(`tileX * 65536 + col * 256`, `tileY * 65536 + row * 256`),
so row 0 is the tile's north edge, column 0 its west edge,
and a tile's last row and column are the same points as its neighbors' first.

- **Why Web Mercator cells:** they line up with the tiles and the coordinates the app already uses,
  so the browser finds a point's cell with a shift, with no reprojection.
- **Why 3.6 m:** the relief that matters is Manhattan's ridges and park slopes,
  whose steepest drops (Morningside's cliff, 25 m over about 50 m) span many cells,
  while anything smaller than a cell, like a curb or a stoop, casts a shadow too short to matter beside the buildings'.
  Halving the cells would quadruple the tiles' size.
- **Why corners, not cell centers:** a ray marched toward the sun crosses tile edges,
  and with corners every point in a tile is bilinearly interpolated from four samples in that one tile,
  with no lookups into a neighbor tile at its edges,
  and the surface is continuous across edges because the shared samples are equal.
  The duplicated row and column cost 0.8%.

### Resampling

Each sample is the mean elevation over a cell-sized square centered on it.
`exportImage` only point-samples (bilinear, nearest, cubic, or majority),
so sampling straight at 3.6 m from a 1 ft source would alias:
a sample would be whatever the single foot under it is, a wall's top or a gully's bottom.
So `terrain_download.py` fetches each tile 4 times finer than its cells
(1,028 by 1,028 pixels of about 0.9 m, the tile's bounds grown by half a cell on each side,
so the pixel grid is the cells' grid split in 4 and centered on the samples),
and `terrain_build.py` averages each sample's 4 by 4 pixels,
skipping pixels outside the DEM's coverage,
then rounds to decimeters.

Checked on the two tiles holding the ground-truth points on Morningside's cliff and Riverside's upper slope,
against the same averaging on an 8-times-finer fetch (0.45 m pixels) as the reference:

| Fetch | RMS difference | 99th percentile | Largest |
| --- | ---: | ---: | ---: |
| 1x, bilinear (sampling straight at the cell corners) | 0.21 to 0.24 m | 0.8 to 1.0 m | 4.1 to 5.3 m |
| 1x, nearest | 0.25 to 0.29 m | 1.0 to 1.2 m | 6.3 to 8.1 m |
| 2x, bilinear | 0.09 to 0.10 m | 0.3 to 0.4 m | 1.8 to 2.3 m |
| 4x, bilinear (chosen) | 0.04 m | 0.1 m | 0.6 to 0.9 m |
| 4x, nearest | 0.04 to 0.05 m | 0.1 to 0.2 m | 0.7 to 1.2 m |

The third ground-truth tile straddles the coverage's edge on the Hudson,
where a box can be partly valid at one fineness and empty at another,
so its differences there say nothing about the averaging.
4x keeps the error well under a decimeter almost everywhere, at a quarter of 8x's download;
8x would be 19 GB.

### No data

Outside the DEM's coverage
(New Jersey, Westchester, Nassau, and open water the bathymetry didn't reach,
such as Upper New York Bay, the middle of the Hudson, and Long Island Sound)
the mask has no valid pixels;
a sample whose box has none is `NODATA`, -32768,
and a box partly outside is the mean of its valid pixels.
Water inside the coverage has values: the river surfaces and harbor bottoms of a topobathymetric model,
which are no ground for anyone on a bridge:
the East River reads down to about -15 m under its bridges.
Bridge and tunnel edges (the walking graph's `bridge` and `tunnel` flags) must not take their ground height from the terrain tiles.
A tile with no data at all would be left out of the tiles and the manifest
(`empty_tiles_dropped` in `stats.json`): 8 in this build, all at the city's edges,
leaving 1,108 tiles, 457 of them with some `NODATA` and 32 more than 90% `NODATA`.
The app clamps all ground at `GROUND_FLOOR_M` (`src/terrainTiles.ts`),
which `terrain_floor.py` measures (on the 2026-12-05 tiles) from the terrain under the nodes of every walking edge
that isn't a `bridge`, `tunnel`, `indoor`, `covered`, or an `elevator`
(a node shared with such an edge counts, since the walk meets the ground there):
842,433 such nodes have terrain (474 are `NODATA` or outside the tiles).
The floor is their 0.01th percentile, -0.60 m, rounded down to a meter: -1 m, with 45 nodes below it.
The minimum, -10.5 m (at world units 632243301, 807413497), is not used:
it is street-level sidewalks, crossings, steps, and an elevator around the Perelman Performing Arts Center
(Greenwich St and Vesey St), a construction pit in the 2017 LiDAR, and the next lowest nodes are similar post-2017 sites.
A floor of -1 m clamps the rivers' bottoms and deep surfaces (down to -15 m),
but not the Hudson's surface off Riverside Park, which reads about -0.9 m.
The app should treat a `NODATA` corner, or a missing tile, as unknown ground,
for instance by falling back to flat ground at the nearest known elevation.

## Tile format (`SLE1`)

Zoom-15 tiles at `tiles/15/<x>/<y>.bin`.
The 4 ASCII bytes `SLE1`, then varints and svarints as in `SLB2`:

```
"SLE1"
z                 varint, always 15
x                 varint, the tile column
y                 varint, the tile row
n                 varint, samples per side, always 257
n * n times, rows from the north, each row from the west:
  residual        svarint, decimeters
```

Each elevation is in decimeters above NAVD88, an int16 (-3,276.7 to 3,276.7 m), or `NODATA` (-32768).
The residuals are the planar predictor's errors:
`residual[r][c] = v[r][c] - v[r][c - 1] - v[r - 1][c] + v[r - 1][c - 1]`,
with `v` taken as 0 outside the tile (row -1 and column -1).
Decoding is two running sums, down each column and then along each row:

```
v = residual
for r in 1 .. n - 1: v[r][c] += v[r - 1][c]   (every c)
for c in 1 .. n - 1: v[r][c] += v[r][c - 1]   (every r)
```

Decode into 32-bit integers and check the range; `NODATA` is an ordinary value to the predictor,
so a region of it costs one byte per sample, and only its edges cost more.
`terrainformat.py`'s `decode_tile` is the reference decoder,
and its `elevation_at` is the reference bilinear lookup;
`src/fixtures/terrain-tile.bin`, written by `terrain_fixture.py`, is a tile the app's decoder is tested against.

### Why this encoding

Elevations as integer decimeters are well within the source's accuracy
and fit int16 across NYC's range,
and a planar predictor suits terrain, which is mostly smooth slopes:
on a slope its residual is 0, where a predictor from the left alone leaves the slope's gradient.
Measured on four tiles (Morningside, Riverside's upper slope, its lower slope on the Hudson's edge, and central Queens),
with gzip at level 6:

| Encoding | Raw | Gzipped |
| --- | ---: | ---: |
| Planar residuals as varints (chosen) | 66 KB | 11 to 29 KB |
| Left-neighbor deltas as varints | 66 KB | 12 to 32 KB |
| Planar residuals as int16 | 132 KB | 14 to 35 KB |
| Elevations as int16 | 132 KB | 20 to 50 KB |

Nearly every residual is under 64 decimeters, so a varint is one byte,
and the bytes left are mostly the DEM's own small-scale roughness, which gzip can't remove.

### Manifest

`tiles/manifest.json`, like the others':
`format` (`SLE1`), `tileZoom`, `coordZoom`, `cells` (256), `noData` (-32768),
`source` (with the `oversample` factor and the `datum`),
`minM` and `maxM` (the lowest and highest elevations in all tiles),
and `tiles[]`, sorted by `x` then `y`, each with `x`, `y`, `bytes`,
`minDm` and `maxDm` (the tile's lowest and highest elevation in decimeters, ignoring `NODATA`,
which bound how far terrain can shade a point),
and `noData` (how many of its samples are `NODATA`).
It's served in columns, without `bytes` (`README.md`, "Served manifest").

## Checks

- **Ground truth** (`terrain_test.py`): bilinear lookups in the built tiles
  against 11 points sampled from the 1 ft source with `getSamples`,
  on Morningside Park's cliff and Riverside Park's slope
  (the last 2 on a north-south line, which fails if the grid shifts half a cell north or south):
  all within 0.43 m, and 8 of the 11 within 0.17 m.
  The worst is mid-cliff at Morningside (30.97 m for 31.4 m),
  where a 3.6 m cell's mean smooths a drop of about 0.5 m per meter;
  the test's tolerance is 0.5 m.
- **Steepest drops** (`terrain_test.py`): along the same two lines,
  the built tiles' steepest drop is 26.7 m within 50 m at Morningside (the source's is at least 25 m)
  and 7.3 m within 40 m at Riverside (the source's is 8 m);
  the test wants each at least the source's, less the 0.5 m tolerance at each end.
- **Shared edges:** neighbors' shared rows and columns come from separate requests;
  `terrain_build.py` compares them (`shared_edge_max_diff_dm` in `stats.json`):
  all 2,018 shared edges are identical.

## Size

From `measure.py` on the 2026-12-05 build: 1,108 tiles, 73.5 MB (22.3 MB gzipped);
the median tile is 66 KB (22 KB gzipped) and the largest 72 KB (32 KB gzipped),
while a tile that's mostly `NODATA` gzips to as little as 187 bytes.
The manifest is 79 KB (12 KB gzipped), and `terrain-tiles.tar.gz` is 22 MB.
That's more than the building tiles (17.7 MB gzipped),
and a walk's 16 to 36 tiles are 0.35 to 0.8 MB gzipped.
