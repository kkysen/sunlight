# Street tree pipeline

Turns NYC Parks' tree inventory into small binary tiles of tree crowns,
which the app fetches around a view or a walk to add tree shade to building shade.
It shares the building tiles' tile scheme, coordinate grid, and varints ([`README.md`](README.md)).

## Running it

```sh
cd pipeline
S=../.scratch/trees
uv run python tree_download.py $S/raw                    # about 90 MB of CSV, resumable
uv run python tree_build.py $S/raw $S/tiles $S/debug     # tiles and manifest.json in $S/tiles, about 10 s
uv run python -m unittest tree_test                      # crown model and format round trip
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

## Tiles

Zoom-15 tiles at `tiles/15/<x>/<y>.bin`, each tree in the tile holding its trunk,
Morton-ordered by trunk position.

### Tile format (`SLT1`)

The 4 ASCII bytes `SLT1`, then varints and svarints as in `SLB1`:

```
"SLT1"
z                 varint, always 15
x                 varint, the tile column
y                 varint, the tile row
treeCount         varint
treeCount times:
  dx              svarint, trunk position as a delta from the cursor
  dy              svarint
  radiusDm        varint, crown radius in decimeters (>= 1)
  baseDm          varint, crown base above the ground, in decimeters
  crownDm         varint, crown's vertical extent (top minus base), in decimeters (>= 1)
  kind            varint: 0 deciduous, 1 evergreen
```

The cursor starts at (0, 0), the tile's northwest corner, and each trunk becomes the new cursor,
so positions are tile-local grid units, as for building vertices.
`treeformat.py`'s `decode_tile` is the reference decoder.

### Manifest

`tiles/manifest.json`, like the buildings':
`format` (`SLT1`), `tileZoom`, `coordZoom`, `source`, `trees` (the total),
`maxTopM` (the tallest treetop, which bounds how far a tree's shadow reaches),
`maxRadiusM`, and `tiles[]`, each with `x`, `y`, `trees`, `bytes`,
and content bounds (`minX`, `minY`, `maxX`, `maxY`, tile-local grid units) covering every crown, not just the trunks.

## Size

From `measure.py` on the 2026-11-28 build: 1,007 tiles, 7.2 MB (5.4 MB gzipped), about 8 bytes per tree;
the median tile is 7.5 KB (5.6 KB gzipped) and the largest 41 KB.
That's about a quarter of the building tiles,
and `tree-tiles.tar.gz` is 5.0 MB.
