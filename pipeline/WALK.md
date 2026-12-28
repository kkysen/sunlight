# Walking graph pipeline

Turns OpenStreetMap's walkable ways in all five boroughs of NYC
into small binary tiles of a walking graph,
which the app fetches for the area around a walk,
stitches across tile edges into one graph,
and routes over with A*, scoring each edge by how much of it is in building shadow.

It shares the building tiles' tile scheme, coordinate grid, and varint conventions
([`README.md`](README.md)), so one decoder module can read both.

## Running it

Needs `uv`, like the building pipeline (`pyproject.toml`, `uv.lock`);
it adds pyosmium (`osmium`, pinned) to read the OpenStreetMap extract.
Downloads and outputs go in the repo's gitignored `.scratch/` directory,
never in `/tmp`.

```sh
cd pipeline
S=../.scratch/walk
uv run python walk_download.py $S/osm                                      # about 500 MB, cached
uv run python walk_build.py $S/osm/new-york-latest.osm.pbf $S/tiles $S/debug   # tiles and manifest.json in $S/tiles
uv run python walk_check.py $S/tiles $S/debug                              # decode, stitch, and check
uv run python -m unittest walk_test                                        # corner links
uv run python measure.py $S/tiles                                          # raw and gzip sizes
```

`$S/tiles` is what gets served.
`$S/debug` holds files only `walk_check.py` uses:
`stats.json` (counts, and why ways were dropped),
`boroughs.json` (borough outlines),
`edge_ways.json` (each tile's OSM way IDs, in edge order),
`ways.json` and `dropped.json` (names and `highway` values of kept and dropped ways),
and `build-stamp.json`.
The build takes about 90 seconds;
sampled while it was building the graph, it was using about 1.4 GB of memory.
With New York's sidewalks ([below](#sidewalks-from-the-curbs)), it takes about 10 minutes.

### Caching

Both steps skip work that's already done, so rerunning the whole sequence is cheap:

- `walk_download.py` first fetches Geofabrik's small `new-york-latest.osm.pbf.md5`
  and skips the download when it matches the MD5 of the cached extract,
  which it keeps in `$S/osm/new-york-latest.osm.pbf.md5` so the 500 MB file isn't rehashed.
  A download goes to a `.part` file and replaces the extract only once its MD5 matches,
  so an interrupted download never leaves a bad extract.
  It also writes `$S/osm/source.json` with the URL, MD5, `Last-Modified`,
  and the OSM data's timestamp (from Geofabrik's `updates/state.txt`).
- `walk_build.py` writes `$S/debug/build-stamp.json` with the extract's MD5,
  a SHA-256 of its own code (`walk_build.py`, `walkformat.py`, and `tileformat.py`),
  and its options,
  and skips the build when all of them match the last build and `manifest.json` exists.

Each takes `--force` to redo the work anyway.

## Source

OpenStreetMap, through Geofabrik's daily New York State extract,
<https://download.geofabrik.de/north-america/us/new-york/new-york-latest.osm.pbf>
(500 MB; there is no NYC-only extract from Geofabrik).
The 2026-11-28 build used the extract of 2026-11-28 01:34 UTC,
with OSM data as of 2026-11-27 21:21 UTC
(MD5 `faa8de1088e193392269ab59fe078e7d`).

The area kept is the OSM boundary relation of the City of New York
(relation 175905, `admin_level=5`, which includes the water between the boroughs):
a way is kept if any of its nodes is inside it, so ways crossing the city line,
like the George Washington Bridge's walkways, are kept whole.
The five boroughs' relations (`admin_level=7`: Manhattan 8398124, Brooklyn 9691750,
Queens 9691819, The Bronx 9691916, and Staten Island 9691948)
are used only by `walk_check.py`.

### License and attribution

OpenStreetMap data is © OpenStreetMap contributors,
licensed under the Open Database License (ODbL 1.0),
<https://www.openstreetmap.org/copyright>.
The tiles are a derivative database, so they are under the ODbL too,
and the manifest says so (`source.license`, `source.attribution`, `source.copyright`).

The app must credit OpenStreetMap and make clear that the data is under the ODbL.
OSMF's attribution guidelines (<https://osmfoundation.org/wiki/Licence/Attribution_Guidelines>)
accept the text "© OpenStreetMap contributors",
suggest linking it to <https://www.openstreetmap.org/copyright>,
and say that an application incorporating a routing engine "must credit OpenStreetMap".
On an interactive map the credit should be visible without interaction,
typically in a corner;
it may collapse after a dismiss, on map interaction, or after five seconds,
as long as the license stays findable.
The app's one line of credits (`index.html`) names OpenStreetMap once, always in view,
for both the map itself and the routing data.

## Walkable ways

`classify` in `walk_build.py` decides, from a way's tags, whether it's walkable
and what its edges' kind and flags are.
On the 2026-11-28 build, 366,462 ways were kept.

A way is walkable when its `highway` (with `_link` removed, so `primary_link` counts as `primary`) is one of:

- paths for people on foot: `footway` (including sidewalks and crossings), `path`, `pedestrian`, `steps`,
  `corridor` (indoor passages), `elevator`, and `track`;
- streets, walked along their centerline when they have no separate sidewalk:
  `living_street`, `residential`, `service`, `unclassified`, `road`,
  `tertiary`, `secondary`, and `primary`;
- `cycleway` and `bridleway`, but only with `foot=yes`, `designated`, `permissive`, or `official`;
- `trunk`, only with such a `foot` tag or a sidewalk (`sidewalk=yes`, `both`, `left`, or `right`);
- `motorway`, only with such a `foot` tag (13 unnamed links in NYC have one).

So FDR Drive (`motorway`), the expressways, `construction`, `proposed`, `platform`, `busway`, and `raceway` are out,
and ferries are out because they're `route=ferry`, not `highway`.

Even then, a way is dropped when:

- `foot=no`, `foot=private`, or `foot=use_sidepath` on a path
  (the last means "use the parallel sidewalk", which is mapped separately);
- `access=no` or `access=private`, unless `foot` allows walking;
- it's a drive-through (`service=drive-through`);
- it's a street with `foot=use_sidepath`, or whose sidewalks are mapped as separate ways on both sides
  (`sidewalk=separate`, or `sidewalk:left`, `sidewalk:right`, and `sidewalk:both`
  giving `separate` on one side and `separate` or `no` on the other),
  since those sidewalks carry the walking instead (29,936 ways),
  checked before the `access` and drive-through rules, so such a private road counts here too;
- it's a `tertiary`, `secondary`, `primary`, or `trunk` road with `sidewalk=no` on both sides,
  where walking in the road isn't an option.

Pedestrian areas (walkable ways with `area=yes`, mostly `highway=pedestrian` plazas) are kept as their outline,
flagged `area`, so a walk can go around or along a plaza,
and paths that meet the outline join it;
a walk doesn't cut across the open plaza.

### Sidewalks and streets

NYC's OpenStreetMap has many sidewalks (`footway=sidewalk`) and crossings (`footway=crossing`) mapped as separate ways,
about 141,000 and 107,000 ways in and around the city,
while other streets have no separate sidewalks.
Streets without separate sidewalks have to stay walkable, along their centerline;
but where the sidewalks are separate,
also walking down the street's centerline would double every block with a parallel path
whose shade is that of the middle of the road, not of either sidewalk.

Streets tagged `sidewalk=separate` are dropped by tag (above).
Many more aren't tagged: in the first build, 44% of the remaining street length
had a separately mapped sidewalk within 15 m on both sides.
So `drop_doubled_streets` also drops a street edge when, at 25%, 50%, and 75% of its length,
a footway, path, or pedestrian way that isn't a crossing runs within about 30 degrees of parallel to it
both on its left and on its right,
within 15 m of the centerline for `residential`, `service`, `unclassified`, `road`, and `living_street`,
and 25 m for busier roads
(NYC side streets are about 18 m between building lines, avenues about 30 m, boulevards up to about 50 m).
That drops 117,525 edges, 3,290 km.

Dropping them must not disconnect anything, since some sidewalks don't join up
(a crossing that isn't mapped, say).
So after taking out every such edge, the pieces left are joined back
by a spanning forest of the dropped edges,
pruned of branches that lead only to nodes that had nothing but dropped edges
(the intersections between doubled streets).
That puts 2,140 edges back, and every node that has any other edge
can reach exactly the same nodes as before:
the component sizes are the same with or without this step,
except for the street-only pieces it removes.
Streets that stay are flagged `street`, so the app can tell a centerline from a path.

### Sidewalks from the curbs

Where OpenStreetMap has no sidewalks, as on most of Philadelphia's streets,
walking the centerline can't tell the sunny side from the shady one.
So with `--curbs`, `walk_sidewalks.py` makes them from the city's own curb lines:
polygons of the land inside each block's curbs.
A line 1.6 m inside a polygon's edge runs along the sidewalks around the block, corners included.
It's kept where a street runs beside it (within 15 m, or 25 m for busier roads, and within about 30 degrees of parallel)
and no mapped walk does (within 5 m).
Land under 10 m across is a median or a traffic island, and has none;
neither do `service` ways (alleys and driveways), which stay walked along their centerline.

These sidewalks are flagged `sidewalk` like the mapped ones, with way ID -1 in `edge_ways.json`,
and are in place before the doubled streets are found, so a street with one on both sides is dropped.
Then they're joined to every walk and alley on the ground that crosses them, and the corners are linked (below),
before any dropped street is put back to keep things connected.
Ends that stop short of anything, as where a mapped sidewalk takes over a few meters to the side,
and whole pieces apart from the main network, are linked like corners to what's within 20 m.

In Philadelphia (2026-12-26), that adds 4,498 km of sidewalks,
and takes the streets walked along their centerline, alleys aside, from 2,943 km to 425 km.

New York has no such layer, so `nyc_curbs.py` makes one from the city's planimetric survey:
the land left between its roads' outlines, which run along the curbs.
Many streets there have no sidewalk, or only one,
so with `--sidewalks`, a line is only kept within 1 m of a sidewalk the city surveyed.

```sh
S=../.scratch/nyc
uv run python nyc_curbs.py $S/raw
uv run python walk_build.py $S/osm/new-york-latest.osm.pbf $S/walk $S/debug --curbs $S/raw/curbs --sidewalks $S/raw/sidewalks
```

In New York (2026-12-26), that adds 1,300 km of sidewalks,
and takes the streets walked along their centerline, alleys aside, from 2,011 km to 1,193 km.
In a sample of what's left, about 5% has a surveyed sidewalk that the graph lacks;
most of the rest has none on one side or both.
The numbers in the rest of this document are from the 2026-11-28 build, before these sidewalks.

### Lawns

People walk straight over an open lawn, so `walk_lawns.py` lays a grid of walks over some of them, 15 m apart, to the 16 nearest directions.
It's joined to the paths beside each lawn, and goes around buildings, water, gardens, fences, walls, and areas closed to the public.

OpenStreetMap maps the White House's lawns as it does the National Mall's, as `landuse=grass` in a park, with nothing to say which is open.
So only the lawns within the boxes in `LAWNS`, checked by hand, get a grid. So far they're all in Washington:
the Mall from 3rd St to 14th St, and the Washington Monument's grounds.
A lawn closed for a while, such as for reseeding, isn't known to be.

In Washington (2026-12-28), that's 11,286 edges over 145 pieces of lawn, 5% more edges in all.

### Closed areas

Ways closed to the public aren't in the tiles, but some of them are open after all, so `closed_build.py` puts them in a file of their own, `closed.json`.
The app walks through an area in it once the visitor's own location has been inside (`src/openedAreas.ts`).
It's apart from the tiles so that a copy of the app from before it can't route through them.

An area is closed ways that meet, but not across an open way or a gate:
being on the sidewalk outside the White House, which was mapped as closed too, says nothing about its grounds.
Its inside is within 15 m of its paths, or in a closed outline (`access=no` or `private`) that it has the most paths in, up to any open path through it.
It's all at least 15 m from every open path and from other areas' paths,
so that a location that's a little off can't open it from the sidewalk.
Tunnels, indoor ways, and roads closed only to people on foot are left out, and so are areas with under 100 m of paths, or that nothing leads to.

```sh
uv run python closed_build.py $S/osm/new-york-latest.osm.pbf $S/tiles   # after `walk_build.py`, for each city
```

It takes about a minute and 1.3 GB of memory for New York. `merge_cities.py` joins the cities' files,
and puts the start of its hash in the served manifest as `closed`, which the app asks for it by.
Coordinates are longitude and latitude in steps of 0.00001 degrees, each point as its change from the one before in its list:

```json
{"format": "closed-1", "areas": [{"inside": [[[-7703720, 3889930, "..."]]], "paths": [[0, -7703812, 3889871, "..."]], "joins": [-7703812, 3889871], "through": null}]}
```

- `inside`: polygons, each an outer ring and then its holes, not closed.
- `paths`: each its `kindFlags`, then its points. Paths meet only at their ends, at the very same point, and are at most about 50 m long.
- `joins`: the paths' ends that an open path goes through, within 3 m.
- `through`: for an area that only a gate leads out of, the number of the area past it, which opens with it, as a visitor inside came through somewhere.
  That one can be too small to be found inside, and then its `inside` is empty.

### Corner links

With a street gone, its sidewalks join only where a crossing is mapped,
and many corners have none in OpenStreetMap,
though in NYC every corner is a legal crosswalk, marked or not.
Walking from one side of 97th Street to the other at 91st Avenue, in Queens,
went down to Atlantic Avenue's crosswalk and back up, 530 m in all.
So `add_corner_links` links sidewalks at each intersection that lost a street,
either to `drop_doubled_streets` or by tag:
an OSM node where 3 or more street arms meet
(a street through it counts 2, one ending at it 1),
counting the streets dropped by tag (60,423 such intersections).

Around each, the closest point of every ground-level footway, path, pedestrian way, or kept street
within 20 m is a candidate end
(a sidewalk is about 7 m from a side street's centerline and 15 m from an avenue's),
using the edge's end node when within 3 m of it, else splitting the edge there.
Pairs of candidates are taken shortest first,
and a pair gets a straight `footway` edge flagged `crossing`
when the graph's shortest walk between them, counting the links added so far,
is more than 2 times the straight line plus 20 m.
Where every crosswalk is mapped, the walk between two corners is at most about 1.5 times the straight line
(two crosswalks to the opposite corner), plus a few meters where a crosswalk is set back,
so nothing is added there.
At 97th Street and 91st Avenue, a T intersection,
the crosswalk on one side of the stem is missing:
a 16 m gap was 65 m to 70 m round by the other side,
which 3 times plus 30 m would have left alone.
Taking the shortest pairs first links each corner to the ones across the street,
not diagonally across the intersection.
A link must not cross a footway, path, or other non-street way other than a crossing,
which would mean cutting through a block or behind another sidewalk (266 rejected),
and one end must be on a path, not a street:
linking two streets' centerlines would put back the dropped street.
A link longer than `--max-edge-m` is skipped, so no edge is longer than it.

That adds 35,619 links (409.8 km, a median of 10 m) and splits 20,692 edges.
Over half join a sidewalk to a kept street's centerline
(a sidewalk that stops short of a street without separate sidewalks);
most of the rest cross a street between sidewalks.
The walk at 97th Street is now 351 m.
Links are stored with way ID 0 in `edge_ways.json`, named `corner link` in `ways.json`.

## Graph

A node is any OSM node that's in two or more walkable ways, or at the end of one,
plus the points added below to split long edges and those that end corner links.
An edge is the stretch of a way between two consecutive nodes,
with the way's full geometry in between.
A stretch that two ways share node for node is kept once (2,955 such).

Edges longer than `--max-edge-m` (50 m) are cut into equal parts at new nodes,
the fewest parts that are each at most 50 m long,
and a closed loop from a node back to itself is cut into at least two.
50 m is about 36 seconds at walking pace,
during which the sun moves under 0.2°,
so the time to use for an edge's shade is well defined,
and an edge's shade fraction describes a stretch shorter than a Manhattan block between two streets (about 80 m);
the app measures the shaded length exactly from the geometry either way.
Shorter would add nodes and bytes for no gain in the shade itself;
longer would make the per-edge time and the largest tile overhang coarser.
After splitting, the median edge is 27 m, and 23 m with the corner links.

Each edge has a **kind**, its `highway` (with `_link` removed),
and **flags** useful for scoring:

| Flag | Bit | Set when |
| --- | ---: | --- |
| `crossing` | 0 | `footway=crossing`, `path=crossing`, or `cycleway=crossing` |
| `sidewalk` | 1 | `footway=sidewalk` |
| `covered` | 2 | `covered` is anything but `no` (arcades, colonnades, sidewalk sheds) |
| `tunnel` | 3 | `tunnel` is anything but `no`, including `building_passage` |
| `indoor` | 4 | `indoor` is anything but `no`, or `highway=corridor` |
| `bridge` | 5 | `bridge` is anything but `no` |
| `area` | 6 | `area=yes`: the edge is part of a pedestrian area's outline |
| `street` | 7 | a street's centerline (`living_street`, `residential`, `service`, `unclassified`, `road`, `tertiary`, `secondary`, `primary`, `trunk`) |

`covered`, `tunnel`, and `indoor` edges can count as shaded whatever the buildings do.
Edges are undirected: OSM's `oneway` is for vehicles, so it's ignored.

### Node identity

A node's identity is its position on the zoom-31 grid:
two tiles that each contain a node at the same `(X, Y)` (in world units, below) contain the same node,
so stitching tiles is merging nodes with equal world coordinates.
The build makes this safe by keeping all node positions unique:
a node that rounds onto the same grid point as another one (two nodes, 1.4 cm apart at most)
is moved one unit (1.4 cm) east until it's free.
That happened twice in the 2026-11-28 build.
No two distinct nodes share a position anywhere in the city.

World coordinates go up to 2<sup>31</sup>, so a key `X * 2^31 + Y` would exceed 2<sup>53</sup>;
in JavaScript, use a string key such as `` `${X},${Y}` ``,
or, within New York alone (tiles `x` 9625 to 9676 and `y` 12295 to 12346, so within 100 tiles of `x` 9600 and `y` 12280),
`(X - 9600 * 65536) * 2^23 + (Y - 12280 * 65536)`, which stays under 2<sup>53</sup>.
The app takes offsets from a corner of the area it loads (`src/walkGraph.ts`), which works anywhere.

## Tiles

### Scheme

The same as the building tiles: slippy-map (Web Mercator, XYZ) tiles at zoom 15,
at `tiles/15/<x>/<y>.bin`, with `y` counted from the north,
about 925 m on a side in NYC.
A walk's area plus a margin covers the same 4 by 4 to 6 by 6 tiles the buildings do,
at a median of 6.8 KB gzipped per tile.

### Which tile an edge is in

Each edge is stored in exactly one tile:
the tile containing the midpoint of its two end nodes,
computed on their world coordinates (below) as
`mx = floor((Xa + Xb) / 2)`, `my = floor((Ya + Yb) / 2)`,
`tileX = floor(mx / 65536)`, `tileY = floor(my / 65536)`.
A tile also contains every node its edges end at,
so a node near a tile edge appears in each tile that has one of its edges.
Since edges are at most 50 m long,
an edge's geometry can extend past its tile by at most about 25 m (the 2026-11-28 build's largest overhang is 24.7 m,
given as `maxOverhangM`, rounded up).
To get every edge that reaches an area, fetch the tiles of the area expanded by `maxOverhangM`;
for routing, fetching a margin of whole tiles around the walk covers it anyway.

### Coordinates

The same zoom-31 grid as the building tiles ([`README.md`](README.md#coordinates)):
world coordinates `(X, Y)` are integers, 2<sup>31</sup> units around the world,
`X` growing east and `Y` growing south, about 1.42 cm per unit in NYC,
and a tile stores them relative to its northwest corner,
`x = X - tileX * 65536`, `y = Y - tileY * 65536`,
which can be negative or past 65535 for edges that overhang the tile.
Each OSM node and split point is rounded to the nearest unit,
so geometry is within 1 cm of OSM's.

To measure an edge in meters, multiply each segment's length in units
by `40075016.686 * cos(lat) / 2^31` at its latitude.

### Tile format (`SLW1`)

A tile is the 4 ASCII bytes `SLW1`, followed by a sequence of varints and nothing else.
**varint** and **svarint** are as in `SLB1` ([`README.md`](README.md#tile-format-slb1)):
unsigned LEB128, and zigzag-encoded signed integers.

The layout, in order:

```
"SLW1"                      4 bytes, ASCII 0x53 0x4C 0x57 0x31
z                           varint, the tile zoom, always 15
x                           varint, the tile column
y                           varint, the tile row
nodeCount                   varint
nodeCount times:
  dx                        svarint
  dy                        svarint
edgeCount                   varint
edgeCount times:
  da                        varint: a = previous edge's a + da (the first edge's a = da)
  db                        varint (>= 1): b = a + db
  kindFlags                 varint
  vertexCount               varint (>= 0), the interior vertices
  vertexCount times:
    dx                      svarint
    dy                      svarint
```

**Nodes.**
Node `i`'s tile-local position is `(cursor.x + dx, cursor.y + dy)`, which becomes the new cursor;
the cursor starts at (0, 0), the tile's northwest corner.
Nodes are numbered 0 to `nodeCount - 1` in file order,
and sorted along a Z-order (Morton) curve so that deltas are small;
the order has no other meaning.
No two nodes in a tile have the same position, and every node has at least one edge in the tile.

**Edges.**
An edge joins node `a` and node `b`, indices into this tile's nodes, with `a < b`.
Edges are sorted by `a`, then `b`, so `da >= 0`.
Its geometry is node `a`, then its interior vertices, then node `b`:
each interior vertex is `(cursor.x + dx, cursor.y + dy)` and becomes the new cursor,
where the cursor starts at node `a`'s position for each edge.
Node `b` isn't repeated in the vertex list.
Consecutive points of an edge's geometry are never equal.
Several edges can join the same two nodes, with different geometry.

**`kindFlags`.**
The low 5 bits (`kindFlags & 31`) are the kind, an index into this list
(also in the manifest's `kinds`):

```
0 footway        5 residential   10 primary    15 corridor
1 path           6 service       11 trunk      16 cycleway
2 pedestrian     7 unclassified  12 motorway   17 bridleway
3 steps          8 tertiary      13 road       18 elevator
4 living_street  9 secondary     14 track
```

The bits above them are the flags, bit `i` of the flag table at bit `5 + i` of `kindFlags`
(so `crossing` is 32, `sidewalk` 64, ..., `street` 4096; also in the manifest's `flags`).
Since `kindFlags < 8192`, it's one or two bytes.

`walkformat.py`'s `decode_tile` is a reference decoder in about 35 lines,
which a TypeScript decoder can follow line by line,
using the same varint reader as `SLB1`.

### Stitching

To build the graph for a walk, decode each fetched tile,
convert its nodes to world coordinates (`X = tileX * 65536 + x`, `Y = tileY * 65536 + y`),
and merge nodes with equal world coordinates into one.
Every edge is in exactly one tile, so no edge is ever duplicated,
and an edge whose tile was fetched is complete:
both of its nodes are in its own tile.
A node at the border of the fetched area may be missing some of its edges,
the ones stored in tiles that weren't fetched.

### Manifest

`tiles/manifest.json` lists every tile that exists;
a tile that isn't listed has no edges and isn't served.
It's written without whitespace; laid out, with one of its 1,107 tiles:

```json
{
  "format": "SLW1",
  "tileZoom": 15,
  "coordZoom": 31,
  "source": {
    "data": "OpenStreetMap",
    "extract": "https://download.geofabrik.de/north-america/us/new-york/new-york-latest.osm.pbf",
    "osmTimestamp": "2026-11-27T21:21:21Z",
    "license": "ODbL-1.0",
    "attribution": "© OpenStreetMap contributors",
    "copyright": "https://www.openstreetmap.org/copyright",
    "built": "2026-11-28T19:58:14Z"
  },
  "kinds": ["footway", "path", "...", "elevator"],
  "kindBits": 5,
  "flags": ["crossing", "sidewalk", "covered", "tunnel", "indoor", "bridge", "area", "street"],
  "maxEdgeM": 50.0,
  "nodes": 821864,
  "edges": 960155,
  "maxOverhangM": 25,
  "tiles": [
    {"x": 9647, "y": 12320, "nodes": 4958, "edges": 6608, "bytes": 59340,
     "minX": -1034, "minY": -857, "maxX": 66500, "maxY": 66764}
  ]
}
```

- `format`, `tileZoom`, and `coordZoom`: always `SLW1`, 15, and 31 for this layout.
- `kinds`, `kindBits`, and `flags`: the kind list and flag bits above.
- `maxEdgeM`: the longest an edge can be, in meters (to within rounding).
- `nodes` and `edges`: totals over all tiles, counting each node once however many tiles it's in.
- `maxOverhangM`: the farthest any edge extends past its own tile, in meters, rounded up.
- `tiles[]`: one entry per tile, sorted by `x` then `y`,
  with its node and edge counts, its size in bytes,
  and the bounds of all its nodes and vertices in tile-local units.

It's served in columns, without the sizes and bounds (`README.md`, "Served manifest").

## Size

From `measure.py` on the 2026-11-28 build (gzip at level 6, as for the building tiles):

| | Raw | Gzip |
| --- | ---: | ---: |
| All files (tiles and manifest) | 9.6 MB | 6.8 MB |
| Tiles only | 9.5 MB | 6.8 MB |
| Largest tile (`15/9647/12320.bin`, Lower Manhattan, 6,710 edges) | 59.9 KB | 37.6 KB |
| Median tile (1,039 edges) | 9.6 KB | 6.8 KB |
| `manifest.json` | 123 KB | 27 KB |

That's 1,107 tiles and 1,108 files,
843,377 nodes and 1,017,287 edges (23,471 km of walkable ways),
about 9.3 bytes per edge.
Gzip saves about 29%.

Together with the building tiles (23.8 MB raw, 17.7 MB gzip),
the data is 33.4 MB raw (24.5 MB gzipped) in 2,172 files,
under 4% of GitHub Pages' 1 GB limit on a published site,
with every file under 125 KB
(limits as listed in [`README.md`](README.md#size), read 2026-11-28).
A walk fetches up to 36 walking tiles alongside the building tiles,
adding a few hundred KB at most, so the 100 GB a month soft bandwidth limit still covers over 100,000 walks.

## Sanity check

`walk_check.py` decodes every tile with the reference decoder and checks
its header, node and edge counts, byte size, and bounds against `manifest.json`,
that every edge's end-node midpoint is in its tile,
that `a < b`, kinds and flags are in range, no geometry repeats a point,
no node repeats within a tile, and every node has an edge.
Then it stitches all tiles by node coordinates
and checks that the totals match the manifest's.

On the 2026-11-28 build, all 1,107 tiles decode with no problems.
The longest edge is 50.01 m (50 m plus rounding) and the median 22.8 m.

**Components.**
The tiles have 7,185 connected components when each is taken alone,
and 2,793 once stitched.
The largest has 711,207 nodes (84% of all),
and the second, 115,549 nodes, is Staten Island,
which has no walking connection to the other boroughs
(the Verrazzano-Narrows Bridge has no walkway, and ferries aren't walkable).
The remaining components are small: Governors Island (3,068 nodes, reached by ferry),
JFK airport's internal paths (1,092), and pieces of a few hundred nodes or less.

| Borough | Nodes | In the citywide largest component | In the borough's own largest component |
| --- | ---: | ---: | ---: |
| Manhattan | 91,633 | 94.7% | 93.6% |
| Brooklyn | 215,734 | 99.2% | 99.2% |
| Queens | 317,530 | 98.2% | 98.1% |
| Bronx | 99,688 | 98.2% | 98.2% |
| Staten Island | 117,973 | 0% | 97.9% |

Manhattan's share is lower partly because of Governors Island (3,068 nodes, 3.4% of Manhattan's).
Without the doubled-street step there were 881,176 nodes and 3,613 components, the largest of 738,110 nodes.
The step removes 59,312 nodes that had only doubled streets' edges
(46,509 of them in the largest component, 12,367 on Staten Island)
and the 153 components made only of such streets;
by construction, it changes no other node's component,
and it moved each borough's shares by under 0.3 points.
Before the corner links, there were 3,460 components, the largest of 691,601 nodes;
the links join 667 of them to others,
and raise each borough's shares by up to 0.9 points.

**Manhattan's connections.**
The edges whose ends are in Manhattan and another borough are all flagged `bridge`
(ways named Brooklyn Bridge Promenade, Manhattan Bridge, Williamsburg Bridge, Queensboro Bridge,
145th Street Bridge, Madison Avenue Bridge, 3rd Avenue Bridge, High Bridge, and Randall's Island Connector,
and 13 unnamed bridge edges on footways, paths, and cycleways;
the George Washington Bridge's walkway, Southwalk, crosses to New Jersey),
except for ground-level ways at Marble Hill
(part of Manhattan on the mainland, joined to the Bronx by streets)
and on Ellis Island (mostly in New Jersey).
With every `bridge` and `tunnel` edge removed,
the component holding most of Manhattan has nodes only in Manhattan (82,691 of them).

**Spot checks.**

- City Hall Park to Cadman Plaza: the shortest walk is 2,097 m,
  1,829 m of it on the Brooklyn Bridge Promenade.
- Battery Park to Grand Army Plaza: 7,009 m, also over the Brooklyn Bridge.
- Columbus Circle to Bethesda Terrace: 1,359 m, through Central Park's paths and West Drive.
- FDR Drive: none of its 131 `motorway` ways are in the graph.
  The 39 kept streets named "FDR Drive" (`primary`, `secondary`, `residential`, and `unclassified`)
  are the surface roads beside it that share its name,
  and so are 13 footways along it.
