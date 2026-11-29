# Sidewalk shed pipeline

Turns DOB's active sidewalk shed permits into bands over the sidewalks in front of those buildings,
which the app counts as shade at any hour and draws on the map.
Sheds go up and come down every week,
so unlike the building, walking, and tree tiles they aren't in the data release:
the Pages workflow (`.github/workflows/pages.yml`) rebuilds them on every deploy and once a day.
Each good build is also saved as `sheds.json` on the data release (replacing the last one),
and if a build fails, that deploy ships the saved copy instead.
With none saved, the deploy has no sheds (the app works without them, and ignores a copy over two weeks old).
A copy is saved only after typecheck, tests, and the build pass, by a separate job that alone can write to the release.
When `data-release` moves to a new tag, that release has no `sheds.json` until the next good build,
so a failed build in that window deploys no sheds.
GitHub turns a scheduled workflow off after 60 days without activity in the repo;
re-enable it on the Actions page if sheds stop updating.

## Running it

```sh
cd pipeline
uv run python shed_build.py ../.scratch/walk/tiles ../.scratch/sheds/out   # about 3 to 6 minutes, mostly Socrata
uv run python -m unittest shed_test                                        # matching a shed to its sidewalks
```

`../.scratch/sheds/out/sheds.json` is what gets served, as `data/sheds/sheds.json`
(locally, `ln -s ../../.scratch/sheds/out public/data/sheds`).
It needs the walking tiles (`WALK.md`) and the network, and nothing else.

## Source

NYC Open Data, "DOB NOW: Build, Approved Permits", dataset ID `rbx6-tga4`
(<https://data.cityofnewyork.us/d/rbx6-tga4>), updated daily.
A shed is a permit with `work_type` "Sidewalk Shed", `permit_status` "Permit Issued"
(not "Signed-off", which means the shed is down), and `expired_date` after today.
On 2026-11-28 that was 7,372 permits for 6,300 buildings, the newest issued three days before.
Older sheds filed in BIS (`ipu4-2q9a`, permit subtype `SH`) are left out: only a few dozen are still unexpired.

A permit says which building (`bin`, plus its address and a latitude and longitude),
but not which sides of it the shed runs along or how long it is.
The latitude and longitude are an address point in the street, not on the building:
a median 14 m from the building's footprint,
and the nearest footprint to that point is the permit's own building only 45% of the time,
so the point alone can't place a shed.
The BIN can: `shed_build.py` fetches those buildings' footprints from NYC's Building Footprints
(`5zhs-2jue`, the buildings' source too, `README.md`), 300 BINs per request.
5,774 of the 6,300 BINs have a footprint (the rest are mostly new buildings not yet mapped).

## Matching sheds to sidewalks

Each footprint (simplified to 0.5 m) is split into its sides,
and each side gets a band reaching 5 m out from the wall (`--width-m`).
A side counts as facing a sidewalk when at least 3 m of a walk edge that a shed can be over
runs through its band within 30 degrees of parallel to the side (a path into the wall, to a side door, doesn't count):
a `footway`, `path`, or `pedestrian` edge that isn't a crossing, a street centerline,
or already covered, in a tunnel, indoors, or on a bridge.
A shed covers all the sides of its building that face a sidewalk,
since the permit doesn't say which:
sheds for facade inspections usually wrap every street front, and others may cover less.
The shed is each run of consecutive kept sides buffered 5 m out as one line with mitred corners,
so it wraps a convex corner without a gap, less the footprint.

5 m is from Midtown's sidewalks: the middle of a sidewalk edge is a median 2.9 m from the nearest wall,
and 77% are within 5 m;
farther out, a band would start reaching the sidewalk across a narrow street.
Streets whose sidewalks aren't mapped separately are walked along their centerlines,
about 9 m or more from the walls, so a shed there covers nothing.
On 2026-11-28, 4,773 of the 5,774 sheds faced a sidewalk, along 10,294 footprint sides.

## Output

`sheds.json`: `source` (the datasets, and `fetched`, when the permits were read),
`widthM`, and `sheds`, each with its `bin` and `polygons`,
each polygon a list of rings (the outer one, then any holes) of `[lng, lat]` points rounded to 6 decimals,
not closed. Pieces under 1 m² are dropped.
It was 1.1 MB, 273 KB gzipped, on 2026-11-28: small enough to load whole once rather than tile.
