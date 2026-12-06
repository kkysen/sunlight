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
      **Speed:** the first 3D routing made Midtown routes 1.1 to 2.1 times as slow as flat (budget: within 10%),
      not from the 3D math but from loose bounds:
      each building's search box reaches down to the lowest ground in the whole area,
      pulling in many buildings that can't reach the walk,
      and edges are cut into more stretches, each tested separately.
      3D only differs from flat where the ground changes along a shadow's path, so it should cost about the same.
      Fix it before landing, keeping results exact:
      reach only as far as the ground drops along each building's own shadow (from the terrain's block minima),
      keep an edge in one stretch where its slope barely changes and use the flat test where the ground is level,
      and make ground profiles cheaper or shared across a window's departure times.
      Measure with `perf stat -e instructions:u` (instruction counts), not wall time, which varies about 30% between runs.
   3. **Open-area trees:** crowns found in NYC's 2017 classified LiDAR point cloud
      (NYC Open Data `7sc8-jtbz`, flown May 2017, about half leaf-off, 10.75 first returns per m²)
      everywhere outside building footprints, not just parks: parks, backyards, campuses.
      The point cloud has no vegetation or building classes, only ground,
      so canopy height is the highest return minus the ground, with our footprints masked out,
      split into crowns (position, radius, top, and base if the returns show it),
      dropping crowns already covered by inventoried trees, all treated as deciduous,
      and written into the existing tree tiles.
      The 109 GB zip stores its 1,894 LAZ tiles uncompressed,
      so each (about 58 MB) is fetched by HTTP range request, processed, and deleted.
      Crown splitting is checked against known counts:
      the Central Park Conservancy's 18,000 trees,
      and Ma et al. 2023's segmentation (<https://doi.org/10.1038/s41597-023-02000-w>, 217/ha in Morningside Park),
      used only to cross-check since its data has no stated license.

## Later

- **Shadow map:** a time slider to see shadows across the map.
- **Building base:** step 4.2 stands a building on the terrain's mean elevation under its outer ring.
  Later, compare that and the city's `ground_elevation` against an independent source (photos or survey points, say),
  and switch to whichever is more accurate, adding `ground_elevation` to the building tiles if it wins.
- **Tree shade on slopes:** step 4.2 tests trees with an exact ray and ellipsoid test on slopes,
  and keeps today's 12-gon test on flat ground.
  Later, use the exact test everywhere.
- **Elevated walkways:** the High Line and the Riverside Drive Viaduct are flagged `bridge` in the walking tiles,
  so step 4.2 treats each as a bridge chain: ends at the street (the High Line's stairs and elevators) take the terrain,
  and the deck is interpolated between them.
  The High Line's ends are where its stairs and elevators meet the deck, and the terrain there is the street's,
  so its deck takes street-level heights, about 9 m below its real height (the Viaduct's two ends are on land at its real height).
  Other elevated ways that aren't flagged `bridge` count as street level.
  Later, give them their own height (per edge, or from OSM's `layer` in the walking tiles),
  with these two and the bridges as tests.

## Known small issues

Deferred from reviews; none breaks anything today.

- **Overlapping shade drawn darker:** tree shade under a building's shadow,
  and evergreen over bare deciduous crowns in winter, darken each other on the map.
  Routing counts them correctly; only the drawing is off.
  Crowns of one opacity are already merged.
  Subtracting the building shadows from tree shade cost 220 to 350 ms more per map update in Park Slope,
  and subtracting evergreens from bare crowns about 120 ms, so neither is done;
  a cheaper way would be drawing both kinds into one layer with a per-feature opacity.
- **Slower windows with trees:** a "Flexible by" window builds a tree index for every 10-minute slice,
  so trees add about 190 ms to a 2-hour window in June (650 to 800 ms in all), most of it indexing.
  Indexing the trees once per walk and only moving their shadows per slice
  would change the order tree shade multiplies in along a segment,
  and so the last bits of each departure's score.
  This is deferred until the user decides whether changing the last bits of each departure's score is acceptable.
  A low sun's long building shadows, not the trees, were what made windows in November slow.
- **Clouds in route choice:** under overcast skies, "Flexible by" could skip suggesting
  a later departure that gains only a little sun.
- **Sheds read twice:** the map (`src/shedLayer.ts`) and the route worker each fetch and parse
  the 1 MB `sheds.json`; the service worker serves the second fetch from its cache,
  so only parsing (10 to 20 ms) is repeated.
