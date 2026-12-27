# Building tiles pipeline

Turns NYC's building footprints (all five boroughs)
into small binary tiles of footprints with heights,
which the app fetches for the area around a walk
and decodes in the browser to compute shadows.

The walking graph tiles, built from OpenStreetMap with the same tile scheme and coordinates,
have their own pipeline in this directory, documented in [`WALK.md`](WALK.md).
So do the trees' crown tiles, in [`TREES.md`](TREES.md),
the ground's elevations, in [`TERRAIN.md`](TERRAIN.md),
the decks of viaducts and bridges, in [`DECKS.md`](DECKS.md),
the places to search for, in [`PLACES.md`](PLACES.md),
the sidewalk sheds, rebuilt daily from building permits, in [`SHEDS.md`](SHEDS.md),
and the subway map, in [`SUBWAY.md`](SUBWAY.md).

These describe New York's data. Philadelphia's sources, and joining the cities, are in [`PHILLY.md`](PHILLY.md), and DC's sources are in [`DC.md`](DC.md).

## Running it

Needs `uv`, which installs the pinned Python and dependencies (`pyproject.toml`, `uv.lock`).
Downloads and outputs go in the repo's gitignored `.scratch/` directory,
never in `/tmp`.

```sh
cd pipeline
S=../.scratch/buildings
uv run python download.py $S/raw                         # about 390 MB of CSV, resumable
uv run python build_tiles.py $S/raw $S/tiles $S/debug    # tiles and manifest.json in $S/tiles
uv run python check_tiles.py $S/raw $S/tiles $S/debug    # decode and compare with the source
uv run python measure.py $S/tiles                        # raw and gzip sizes
uv run python -m unittest discover -p '*_test.py'    # unit tests (plain `unittest` finds none)
```

`$S/tiles` is what `merge_cities.py` joins with the other layers and cities into what's served (`PHILLY.md`).
`$S/debug` holds `stats.json` (cleaning counts)
and `tile_ids.json` (each tile's source `doitt_id`s, in tile order),
which only `check_tiles.py` uses.

## Source

NYC Open Data, "BUILDING", dataset ID `5zhs-2jue`
(<https://data.cityofnewyork.us/d/5zhs-2jue>),
published by the Office of Technology and Innovation (OTI) and updated weekly.
Its field documentation is the city's metadata page,
<https://github.com/CityOfNewYork/nyc-geo-metadata/blob/master/Metadata/Metadata_BuildingFootprints.md>.

`download.py` reads the SODA endpoint, `https://data.cityofnewyork.us/resource/5zhs-2jue.csv`,
50,000 rows per page, ordered by `doitt_id` and paged with `$where=doitt_id > <last>`.
(The `/api/views/5zhs-2jue/rows.csv` bulk export is deprecated,
with a `Sunset` header of 2026-12-22.)

Fields used, as the metadata defines them:

- `the_geom`: the footprint, "the full perimeter outline of each building as viewed from directly above",
  as WKT `MULTIPOLYGON` in EPSG:4326 (longitude, latitude).
- `height_roof`: "Roof height above ground elevation, in feet (not above sea level)."
  "Records where this is zero or NULL mean that this information was not available."
  Since it is already relative to the ground,
  the building's height is `height_roof * 0.3048` meters,
  with no need to subtract `ground_elevation`
  (which is the ground's elevation above the NAVD88 datum, in feet).
- `feature_code`: the kind of structure.
  `1003` is a "Placeholder (triangle for permitted bldg)",
  a stand-in triangle used where the city has no outline.
- `doitt_id`: OTI's stable unique ID, used for paging and by `check_tiles.py`.

## Cleaning

Counts are from the download of 2026-11-28 (1,082,928 rows),
as `build_tiles.py` writes them to `stats.json`.

| Case | Count | Handling |
| --- | ---: | --- |
| `feature_code` 1003, placeholder triangle | 34 | dropped: the outline isn't real |
| `height_roof` NULL | 0 | would be dropped (height not available) |
| `height_roof` zero, not a placeholder | 691 | dropped (height not available) |
| `height_roof` negative | 0 | would be dropped |
| `height_roof` over 1,600 ft (488 m) | 0 | would be dropped: no NYC roof is that tall |
| `height_roof` under 3 ft (0.9 m) | 7 | kept: implausible for a building, but its shadow is negligible |
| `height_roof` 3 to 8 ft | 6,383 | kept: 6,111 of them are garages (`feature_code` 5110), which are that low |
| no geometry | 0 | would be dropped |
| degenerate after quantizing | 0 | would be dropped |
| **kept** | **1,082,203** | |

Zero-height buildings are dropped rather than given a made-up default,
since the city says the height is simply unknown;
that's 0.06% of buildings, of which 500 are ordinary buildings (`feature_code` 2100),
77 garages, and the rest parking, canopies, and other structures.
The tallest kept roof is 1,550 ft (472.4 m), Central Park Tower's.

Every other kind of structure is kept and extruded from the ground,
including the 117 skybridges (`feature_code` 2110) and 23 cantilevered buildings (1006),
which really start above the ground,
so their shadows are slightly too long on the side near the building.
8 source footprints are invalid by `shapely`'s rules (e.g. self-touching rings);
they're kept as they are.
No source row has more than one polygon; 1,891 polygons have holes (courtyards).

## Tiles

### Scheme

Tiles are slippy-map (Web Mercator, XYZ) tiles at zoom 15,
at `tiles/15/<x>/<y>.bin`, with `y` counted from the north as usual.

At NYC's latitude a zoom-15 tile is about 925 m on a side.
A walk of a few kilometers, plus a margin for shadow length
(a 100 m building's shadow is about 190 m long at the late-November noon sun),
covers roughly 4 by 4 to 6 by 6 tiles:
16 to 36 requests of about 15 KB gzipped each (the median), so well under 1 MB.
Zoom 14 (1.85 km) would fetch up to four times the area actually needed at a walk's edges,
and zoom 16 (460 m) would quadruple the number of requests and files
for little saving.

### Which tile a building is in

Each building is stored in exactly one tile:
the tile containing the center of its bounding box,
computed on its quantized coordinates (below) as
`cx = floor((minX + maxX) / 2)`, `cy = floor((minY + maxY) / 2)`,
`tileX = floor(cx / 65536)`, `tileY = floor(cy / 65536)`.
So a building is never split or duplicated,
but it can extend past its tile's edges, by at most half its bounding box.
Across NYC no building extends more than `maxOverhangM` meters past its tile
(424 m in the current build, for a very long building in tile 15/9668/12328;
the median tile's farthest overhang is 19 m and 99% of tiles' are under 110 m),
and each tile's manifest entry gives the exact bounds of its contents.
To get every building that reaches an area,
fetch the tiles whose manifest bounds intersect it
(or, more simply, the tiles of the area expanded by `maxOverhangM`).

### Coordinates

Coordinates are integers on a global Web Mercator grid at zoom 31,
so each zoom-15 tile is 65,536 units on a side
and a unit is 2<sup>-31</sup> of the world's width:
1.87 cm at the equator, about 1.42 cm on the ground in NYC.
For a world point (`X`, `Y`) in these units,
with `X` growing east and `Y` growing south:

```
lon = X / 2^31 * 360 - 180
lat = atan(sinh(pi * (1 - 2 * Y / 2^31))) * 180 / pi
```

and ground meters per unit at latitude `lat` are `40075016.686 * cos(lat) / 2^31`.
In a tile, coordinates are stored relative to the tile's northwest corner:
`x = X - tileX * 65536`, `y = Y - tileY * 65536`.
They're usually in `[0, 65536)`, but can be negative or larger for buildings that overhang their tile.

Footprints are simplified with Douglas-Peucker at a tolerance of 0.1 m
(`--simplify-m`), far below anything that shows in a shadow,
then rounded to every fourth unit of the grid (5.7 cm in NYC),
so a decoded vertex is within about 0.14 m of the source outline.
A ring left with fewer than 3 different vertices is dropped.

### Tile format (`SLB2`)

A tile is the 4 ASCII bytes `SLB2`, followed by a sequence of varints and nothing else.

- A **varint** is an unsigned integer in LEB128:
  7 bits per byte, least significant group first,
  with the high bit (`0x80`) set on every byte except the last.
  All values fit in 53 bits, so a JavaScript `number` holds them exactly
  (decode with multiplication by powers of 128, not 32-bit shifts, to be safe).
- An **svarint** is a signed integer zigzag-encoded into a varint:
  `n >= 0` is stored as `2n` and `n < 0` as `-2n - 1`,
  so it decodes as `u % 2 == 0 ? u / 2 : -(u + 1) / 2`.

The layout, in order:

```
"SLB2"                      4 bytes, ASCII 0x53 0x4C 0x42 0x32
z                           varint, the tile zoom, always 15
x                           varint, the tile column
y                           varint, the tile row
buildingCount               varint
heightDm[]                  a varint per building, height above ground in decimeters (>= 1)
polygonCount[]              a varint per building (>= 1)
ringCount[]                 a varint per polygon (>= 1): the exterior ring, then its holes
vertexCount[]               a varint per ring (>= 3)
dx[]                        an svarint per vertex
dy[]                        an svarint per vertex
```

Values of a kind are stored together, a column at a time, since gzip finds more to repeat in them than interleaved:
all the buildings' heights, then all their polygon counts, and so on, each in the order of the buildings,
their polygons, those polygons' rings, and those rings' vertices.
A column's length is the sum of the column of counts it depends on (`ringCount` has the sum of `polygonCount` entries).

Vertex coordinates are deltas in steps of 4 units, from the vertex before in the whole tile,
across rings, polygons, and buildings alike, and the first from (0, 0), the tile's northwest corner:
the `i`th vertex is at `x = 4 * (dx[0] + ... + dx[i])`, `y = 4 * (dy[0] + ... + dy[i])`.
The result is the tile-local `(x, y)` described above.

Rings are not closed: the first vertex isn't repeated at the end,
so close each ring back to its first vertex.
Consecutive vertices are never equal.
Exterior rings run counterclockwise on a north-up map and holes clockwise.
Since tile `y` grows south, that means that in tile coordinates
an exterior ring's shoelace sum, `sum(x[i] * y[i+1] - x[i+1] * y[i])`, is negative,
and a hole's is positive.
A building with several polygons is one building with several separate parts,
all at the same height.

Buildings are sorted along a Z-order (Morton) curve of their bounding box centers,
so neighbors are close in the file and their deltas are small.
The order has no other meaning.

`tileformat.py`'s `decode_tile` is the reference decoder, and `src/tiles.ts` has the app's.

Builds before 2026-12-26 are in `SLB1`: the same values, but each building's, polygon's, ring's, and vertex's together,
and vertices on every unit of the grid. The app doesn't read it, but `decode_tile` does,
and `merge_cities.py` re-encodes it (`upgrade_tiles.py`), so a city needn't be built again.

### Manifest

`tiles/manifest.json` lists every tile that exists;
a tile that isn't listed has no buildings and isn't served.

It's written without whitespace; laid out, with one of its 1,063 tiles:

```json
{
  "format": "SLB2",
  "tileZoom": 15,
  "coordZoom": 31,
  "source": {
    "dataset": "NYC Open Data BUILDING (5zhs-2jue)",
    "url": "https://data.cityofnewyork.us/d/5zhs-2jue",
    "built": "2026-11-28T19:26:39Z",
    "commit": "67f0f27…"
  },
  "simplifyM": 0.1,
  "buildings": 1082203,
  "maxHeightM": 472.4,
  "maxOverhangM": 424,
  "tiles": [
    {"x": 9664, "y": 12323, "buildings": 4128, "bytes": 79141,
     "minX": -576, "minY": -736, "maxX": 66064, "maxY": 65936}
  ]
}
```

- `format`, `tileZoom`, and `coordZoom`: always `SLB2`, 15, and 31 for this layout.
- `simplifyM`: the simplification tolerance the tiles were built with.
- `commit`, in every layer's `source`: the commit whose scripts built it, with `+changes` if they had any that weren't committed (`build_record.py`).
  Layers built before 2026-12-28 don't have it.

- `buildings`: the total number of buildings in all tiles.
- `maxHeightM`: the tallest building, in meters,
  which bounds how far any shadow reaches: `maxHeightM / tan(sunAltitude)`.
- `maxOverhangM`: the farthest any building extends past its own tile, in meters, rounded up.
- `tiles[]`: one entry per tile, sorted by `x` then `y`,
  with its building count, its size in bytes,
  and the bounds of all its vertices in tile-local units
  (which go outside `[0, 65536)` where buildings overhang).

### Served manifest

The app loads every layer's manifest whole, so `merge_cities.py` writes them smaller (`served_manifest.py`):
the same but for `tiles`, which has a column of numbers per field instead of an object per tile,
and only the fields the app reads.
The first two tiles of the buildings, with what else changes:

```json
{
  "boundsUnits": 256,
  "tiles": {
    "x": [9531, 9532],
    "y": [12408, 12407],
    "buildings": [1, 261],
    "minX": [240, 88], "minY": [81, 148], "maxX": [250, 260], "maxY": [89, 265]
  }
}
```

- **Buildings and trees:** `x`, `y`, `buildings` or `trees`, and the content bounds.
- **Walking graph:** `x`, `y`, `nodes`, and `edges`.
- **Terrain:** `x`, `y`, `minDm`, `maxDm`, and `noData`.

The content bounds are in steps of `boundsUnits` tile-local units (3.6 m), rounded outward, never inward,
since they decide which tiles are loaded for the shadows over an area.
`minX` is `floor(min / 256)`, read as `256 * minX`,
and `maxX` is `floor(max / 256) + 1`, the step just past the content, read as `256 * maxX - 1`,
so content that ends within its tile is never read as reaching into the next one.

There's no size in bytes: the app checks each tile against the counts, content bounds, or heights here instead
(`checkedDecoder` in `src/tileSource.ts`), to catch one of another data release.
The three cities' four manifests are 41 KB gzipped. For the first two, this took them from 118 KB, as objects with sizes and exact bounds, to 35 KB.

## Size

From `measure.py` on the 2026-11-28 build, re-encoded as `SLB2`
(gzip at level 6, as servers compressing on the fly typically use):

| | Raw | Gzip |
| --- | ---: | ---: |
| All files (tiles and manifest) | 23.8 MB | 17.7 MB |
| Tiles only | 23.7 MB | 17.7 MB |
| Largest tile (`15/9664/12323.bin`, 4,128 buildings) | 79.1 KB | 57.6 KB |
| Median tile | 20.2 KB | 15.2 KB |
| `manifest.json` | 108 KB | 24 KB |

That's 1,063 tiles and 1,064 files,
about 22 bytes per building (6.3 million vertices after simplification, from 9.7 million).
Gzip saves only about 25%, since varints are already dense.
The coarser grid and the columns together took 21% off the gzipped tiles of `SLB1`.
The build takes about a minute and peaks at about 1 GB of memory.

GitHub Pages' limits, from <https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits>
(read 2026-11-28):
published sites "may be no larger than 1 GB",
source repositories have "a recommended limit of 1 GB",
there's a "*soft* bandwidth limit of 100 GB per month",
and deployments time out after 10 minutes.
The page states no limit on the number of files or on a file's size;
Git itself, per <https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github>,
warns above 50 MiB per file and blocks files over 100 MiB.

So the tiles fit easily:
under 3% of the 1 GB site limit, with every file under 100 KB.
At well under 1 MB of tiles per walk,
100 GB a month covers over 100,000 walks.
Committing a rebuilt 24 MB of tiles to the repository on every data update
would grow its history toward the 1 GB recommendation after a few dozen updates,
so deploying them from a GitHub Actions build rather than committing them is worth considering.

## Data releases

The app is deployed with the GitHub release named in `data-release`, which is always all the layers of all the cities.

- Each deploy that changes the data gets a new release, named by its date, such as `data-2026-12-27`, with what's new in its title.
  The name is part of the deploy's cache key and matches the data to the commit, so files aren't replaced under an old name.
- Once a release has been live and working for a day, all but it and the two before it are deleted, but not their git tags.
  A layer can't always be built again as it was, since cities' data and OpenStreetMap change.

## Sanity check

`check_tiles.py` decodes every tile with the reference decoder and checks
its header, building count, byte size, and content bounds against `manifest.json`,
that every building's bounding box center is inside its tile,
that exterior rings and holes are oriented as documented,
and that the total matches the kept count.
Then, for 8 sample tiles (the largest, the median, the smallest, and 5 random ones),
it looks up every building's source row by `doitt_id`
and checks its height and its footprint.

On the 2026-11-28 build, all 1,063 tiles and 1,082,203 buildings decode and match,
with no misoriented rings.
Across the 12,404 sampled buildings,
the largest footprint deviation (Hausdorff distance from the source outline)
was 0.103 m, within the bound of 0.111 m (0.1 m simplification plus quantization),
and the largest height error was 0.050 m, the decimeter rounding.
For example, building `doitt_id` 250658 in tile 15/9630/12341
decodes at 9.2 m (source: 30.09 ft, 9.17 m),
with its vertices matching the source's to about 1e-7 degrees (1 cm).
