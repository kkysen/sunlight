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

## Later

- **Sidewalk sheds:** NYC's scaffolding is real shade.
  Building-permit data may list them; the dataset still needs checking.
- **Shadow map:** a time slider to see shadows across the map.

## Known small issues

Deferred from reviews; none breaks anything today.

- **Tree manifest refetched:** when the tree manifest fails to load,
  `src/shadowWorker.ts` fetches it again on every pan or zoom, since a failure isn't cached.
  Cache the failure for a few minutes, as `src/clouds.ts` does.
- **Tree shade dropped when zoomed out:** above `MAX_TREES` (6,000) trees in view,
  tree shade isn't drawn at all, with no note on the map.
  Say so, or draw the largest crowns only.
- **Overlapping shade drawn darker:** tree shade under a building's shadow,
  and overlapping evergreen and deciduous crowns, darken each other on the map.
  Routing counts them correctly; only the drawing is off.
  Clip tree shade by building shadows, or draw each kind as one merged layer.
- **Slower windows with trees:** a "Flexible by" window builds a tree index for every 10-minute slice,
  about 25 to 30% slower than without trees.
  Index the trees once per walk and only move their shadows per slice.
- **Late overcast note:** if a route finishes before the forecast arrives,
  its status line gets the "sun and shade barely differ" note only at the next re-plan
  (the sun panel updates right away).
- **Clouds in route choice:** under overcast skies, "Flexible by" could skip suggesting
  a later departure that gains only a little sun.
