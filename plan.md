# Plan

What we intend to build, and in what order.
Once something is built, it moves to [`spec.md`](spec.md).

## Decisions

- **Platform:** a progressive web app, one codebase for Android and iOS,
  installed from the browser rather than an app store.
  A native iOS app would need Apple's paid developer program
  to reach other people's iPhones.
- **Hosting:** GitHub Pages to start with, for both the app and its data tiles.
  If the data outgrows GitHub Pages' limits,
  move the tiles to other static hosting.
- **Data releases:** each data build (building, walking, and tree tiles) is published
  as a file on a GitHub release, not committed to the repo.
  The deploy workflow downloads the current release into the site before building.
  Sidewalk sheds, which change weekly, are the exception:
  the workflow builds them from that day's permits, and runs daily for them.
  A separate job, the only one that can write to the release, saves each good build there as `sheds.json`
  (after typecheck, tests, and the build pass), to deploy if a later shed build fails.
- **Caching:**
  - Locally, pipelines keep their downloads and skip re-downloading
    while the source is unchanged, and skip rebuilding while inputs and code are unchanged.
  - In CI, `bun` packages are cached by `bun.lock`,
    and the downloaded data release by its tag.
  - On phones, the service worker caches tiles once fetched,
    versioned so a new data release never mixes with old tiles.
- **No server:** shadows and routes are computed in the browser,
  so the app and its data are static files.
- **Region:** all of New York City (all five boroughs) first,
  since NYC Open Data has a roof height for every building.

## How it works

1. **Sun position.**
   For the time you'll be walking,
   compute the sun's azimuth and altitude at your location (`suncalc`).
2. **Shadows.**
   Each building is its footprint extruded to its roof height
   (NYC Open Data building footprints).
   Its shadow on the ground is the footprint swept away from the sun
   by `height / tan(altitude)`.
   In late November in NYC the sun peaks around 28° up,
   so shadows are about twice as long as buildings are tall.
3. **Street network.**
   Walkable ways (sidewalks, footpaths, crossings, and park paths) from OpenStreetMap,
   split into short segments.
4. **Scoring.**
   For each segment, the fraction of its length in shadow at the time you'd reach it,
   since the sun moves during a walk.
5. **Routing.**
   A* over that graph, with cost `length * (1 + w * shade)` in sun mode
   or `length * (1 + w * sun)` in shade mode,
   where `w` sets how much farther you're willing to walk for it
   (e.g. "up to 15% farther for sun").

Shadows are computed in the browser, only for the area around your route:
a walk covers a few thousand buildings and street segments,
which a phone handles in well under a second.

## Components

- **App:** a progressive web app (PWA) in TypeScript with MapLibre GL JS,
  installable from the browser on Android (Chrome, "Install app")
  and iOS (Safari, Share, "Add to Home Screen"),
  hosted on GitHub Pages.
  If native features are ever needed, wrap it with Capacitor.
- **Data pipeline:** a script that turns NYC building footprints and an OpenStreetMap extract
  into small tiles of buildings and walking graph,
  served next to the app.

## Milestones

1. **Skeleton:** check the app installing and drawing shadows on a phone.
   (Everything else is built; see [`spec.md`](spec.md).)
2. **Routing:** check on a phone (built; see [`spec.md`](spec.md)),
   including dragging the start and destination markers by touch.
   No shared building-tile cache between the two workers:
   the service worker already serves the second worker's tile fetches from its cache,
   and decoding a walk's 15 tiles takes about 22 ms on a desktop
   (perhaps 100 ms on a phone, once per tile per worker), too little to be worth it.
3. **Planning ahead:** check on a phone (built; see [`spec.md`](spec.md)).
   Pick a future departure time and date ("leave at").
   Shadows depend only on the time and place,
   so a walk tomorrow afternoon is computed the same way as one now.
   Also suggest the best time to leave within a window
   (e.g. "between 1 and 3 pm"), comparing routes across departure times.

4. **Terrain and open-area trees.**
   NYC isn't flat: Morningside Park drops 31 m east from Morningside Drive, 25 m of it within about 50 m,
   and Riverside Park drops 30 m west over about 450 m (2017 bare earth, checked against USGS).
   On a late afternoon, the cliff and the buildings on top of it shade Morningside Park
   much farther east than a flat map shows; Riverside's slope gets its sun later in the day.
   Both are the test cases. Built in this order, each its own branch with an Opus review:
   1. **Terrain tiles:** NYC's 2017 LiDAR bare-earth DEM,
      fetched resampled to 2 to 5 m cells from New York State's ImageServer
      (`elevation.its.ny.gov`, `NYC_TopoBathymetric_2017_1_meter`, `exportImage`, meters above NAVD88),
      into zoom-15 tiles beside the others in the data release.
      Fallbacks for the same data: NYS's 32 1-ft GeoTIFF tiles (17.5 GB),
      or USGS 3DEP's 1 m DEM (2013 to 2014, public domain).
   2. **Shadows in 3D:** each building stands on its own ground,
      its roof at `ground_elevation + height_roof` (both already in the footprints, feet above NAVD88),
      and every shadow, building, tree, or terrain, lands on the ground where it falls, higher or lower than its source.
      The terrain itself casts shadows too, found by marching from a point toward the sun over the DEM.
      Routing scores each stretch at its own ground height, and the map draws shadows where they land.
      Bridge and tunnel edges (the walking graph's `bridge` and `tunnel` flags) must not take their ground height from the terrain tiles:
      the DEM is topobathymetric, so it reads the water below a bridge, down to about -15 m in the East River.
      Built, for routing and the map (see [`spec.md`](spec.md)).
   3. **Open-area trees:** crowns everywhere outside building footprints, not just parks, from NYC's 2017 LiDAR.
      Built (see [`pipeline/TREES.md`](pipeline/TREES.md)), in the `data-2026-12-23` release.
   4. **Viaducts and bridges** (built; see "Decks" in `spec.md` and `pipeline/DECKS.md`):
      elevated tracks, highways, and bridges cast shade, and a walk on one is at its deck's height.
      1. **Data:** a file of decks, each an outline with its height, made by the pipeline
         from the city's planimetric outlines (`r9cu-9r7b`, 2,247 bridges and tunnels),
         its elevated stations (`dwer-xbgx`),
         and the heights it surveyed along decks (`9uxf-ng6q`, 11,433 points).
         OpenStreetMap isn't needed: the city's outlines cover 97% of its elevated track and 92% of its road bridges,
         and most of the rest looks to be outside the city or at ground level.
      2. **Shade:** a deck is a raised slab, not a solid block:
         with the sun 30° up, one 10 m high shades ground about 17 m away, and the street right under it can be sunny.
         Rail decks count as full shade to start, though open tracks let some sun through between the ties.
         No measured share is known. With one, routing would add rail decks as it does trees, which block part of the sun.
      3. **Map and routes:** both use it, and a walk on a deck isn't shaded by that deck.
      4. **Deck heights:** walks on the High Line and other bridges take the surveyed heights, not their ends'.

## Later

- **Choosing wider or finer shadows:** a button to wait for shadows in wider views than are drawn on their own,
  or for the hills and trees left out of them, if the automatic limits turn out too low.
- **Building base:** step 4.2 stands a building on the terrain's mean elevation under its outer ring.
  Later, compare that and the city's `ground_elevation` against an independent source (photos or survey points, say),
  and switch to whichever is more accurate, adding `ground_elevation` to the building tiles if it wins.
- **Tree shade on slopes:** step 4.2 tests trees with an exact ray and ellipsoid test on slopes,
  and keeps today's 12-gon test on flat ground.
  Later, use the exact test everywhere.

- **Lawns, closed areas, and hours:** walks follow only mapped paths, skip those closed to the public, and ignore opening hours.
  - **Lawns:** built for the National Mall and the Washington Monument's grounds (`pipeline/WALK.md`, "Lawns").
    Next, a checked list of others: more of DC's, such as the Ellipse and beside the Lincoln Memorial, then the other cities' big parks.
  - **Closed areas:** built: walks go through one once the visitor's own location has been inside (`pipeline/WALK.md`, "Closed areas").
    Next:
    - **A list of the opened areas**, and of the ones kept closed, to change either later: the notice's button is only there for 30 seconds.
      Each needs a name to show, such as the nearest named place, since only a point in it is kept.
    - **Weak signal:** a fix has to be accurate to 10 m, which is rare between tall buildings, so an area there may never open.
      Take less accurate fixes too, but ask for more of them, over longer, and farther inside the area the less accurate they are.
      A phone's errors there last for minutes, so many fixes in one spot aren't many separate ones: count them only as the visitor moves along the area's own paths.
    - **Elevation:** use the phone's altitude, where it gives one that's accurate enough, to tell the ground from what's over or under it,
      so that being on a bridge, a raised walkway, or an upper floor doesn't open the area below, nor the other way around.
      The terrain tiles have the ground's height, and the decks have the bridges'.
      First check on real phones how accurate it is, and what it's measured from: sea level and the ellipsoid that GPS uses are about 30 m apart here.
      Without a good altitude, it decides as it does now.
  - **Hours:** OpenStreetMap has them for 11 of DC's 1,732 parks and gardens, so big parks need a checked list, and other cities may have rules to use.

- **More cities:** after DC (`pipeline/DC.md`), Hudson County and Newark, then Boston.
  Before any LiDAR is downloaded in full, time it on a few tiles and read only what's needed:
  - **Hudson County and Newark:** there are two surveys, and which to use isn't decided.
    The one of 2014 (NOAA 4921) is in 132 files that `copc_lidar.py` can read, about 2 GB of them at 1.3 m between returns.
    It was flown in March, without leaves, and the parts sampled had no trees labeled.
    The one of 2023 (USGS `NJ_NE6County_B23`) is 36 GB of plain LAZ, which can't be read in part that way, on a server that refuses 8 downloads at once.
    The footprints found so far are from imagery of about 2013, so newer buildings need another source.
    There are no city outlines of sidewalks or bridges, and street trees only for Jersey City and Hoboken.
  - **Boston:** the USGS's `MA_CentralEastern_1_2021`, in Entwine's octree, which can be read thinned and in part.
    It labels buildings, but little vegetation, so its trees need the city's land cover of 2024.
    The city has buildings with heights, street trees, sidewalks, curbs, and addresses, but no bridges.

## Known small issues

Deferred from reviews; none breaks anything today.

- **Bridge walkways still too sunny:** the Brooklyn and Macombs Dam Bridges have a third to a half of the shade the LiDAR's returns give them,
  since much of what is over them fills too little of a 2 m block (`pipeline/bridge_structure.py`).
  And 42 of the 144 bridges with a walkway have no LiDAR saved, so they have only the surveyed heights, and no towers or trusses.
- **Some bridge walks still under their deck:** in three areas with 37.6 km of bridge walks on a deck, 0.5 km are put below its underside
  (`WalkGround` in `src/ground.ts`), so the deck shades them. More than half of that really is an underpass, going by OpenStreetMap's `layer`.
  And about 0.1 km that is really under a higher bridge is put on it, so counts as in the sun:
  the walking tiles don't have the `layer` that would tell.
- **3D routes slower than flat ones:** on the terrain, planning a 5 km evening walk from nothing takes about 1.7 times the instructions it does on flat ground
  (about 0.1 s more), and its 2-hour window 1.3 times.
  For a single departure it's mostly reading the ground along each edge once and finding each building's and tree's own ground;
  for a window, it's following rays for the ground's own shadow when the sun is lower than ordinary slopes.
  Measure any fix with `perf stat -e instructions:u`, since wall time varies about 30% between runs, and more on a busy machine.
- **Sheds read twice:** the map (`src/shedLayer.ts`) and the route worker each fetch and parse
  the 1 MB `sheds.json`; the service worker serves the second fetch from its cache,
  so only parsing (10 to 20 ms) is repeated.
