# Spec

What's currently implemented.
What's planned but not built yet lives in [`plan.md`](plan.md).

## App

A progressive web app in vanilla TypeScript (`strict`), built with Vite,
using MapLibre GL JS.

- **Map** (`src/map.ts`, `src/basemap.ts`) is one continuous map, with data for New York City, Philadelphia, and Washington, DC (`src/cities.ts`).
  What's on screen loads by itself, wherever that is; there's no city to choose.
  It opens at walking scale where the last visit ended, kept only on the device,
  or beside Columbus Circle on a first visit; a location, if allowed, takes over from there.
  Away from every city, the sun panel offers the way to the nearest one.
  The free OpenFreeMap "liberty" base style keeps its sources and attribution,
  with flatter roofs, light streets, and fewer vehicle symbols so shadows stand out.
  "Transit" shows subway lines in the MTA's colors at every zoom (`src/subway.geojson`, from `pipeline/SUBWAY.md`), PATH's in blue-gray, and SEPTA Metro's, PATCO's, and Washington's Metro's in theirs,
  with colors that share a corridor side by side,
  stations from zoom 10.5, their names and routes from 13, bus stops from 16, and entrances from 17.
  The lines fade at walking scale, so the shadows and the walk stand out.
  From zoom 14, the subway's own tracks fade in over them, each where it really runs, from the base map's tiles.
  Other railways' tracks and stations come from the base map.
  Pitch is fixed at 0 (flat).
  MapLibre's worker is bundled by Vite and set with `setWorkerUrl`.
  Map controls stay clear of the notch and home indicator (safe-area insets).
- **Location** uses one high-accuracy watch for the camera and start pin.
  It starts on a tap of the location arrow, or on opening the map if permission was already granted.
  iPhones and iPads ask on opening too, unless it's refused, since they often forget the answer between visits.
  If no first fix comes in 15 seconds, it tries once more for a rougher one.
  Panning releases the camera while the start pin keeps following you.
  The arrow recenters, and the stop button or dropping a manual start ends the watch.
  Temporary signal loss keeps the last position until the next fix.
- **Closed areas** (`src/openedAreas.ts`, `src/closedAreas.ts`): walks skip what OpenStreetMap has as closed to the public,
  until the visitor's own location has been inside, since then it's probably open.
  That takes 3 fixes in a row over 20 seconds, each to within 10 m and not faster than a run, in the same area and at least 15 m from every open path.
  The walk is planned again, and a notice says so for 30 seconds, with a button that keeps the area closed for good.
  Only a point in each opened area is kept, in the browser's own storage on the device, so a new data release can change the areas.
  The areas of every city are one file, downloaded only while using the location or once one has been opened.
- **Sun** (`src/sun.ts`):
  `sunPosition(date, lat, lng)` gives the sun's azimuth
  (compass degrees, 0 = north, clockwise) and altitude (degrees above the horizon),
  from `suncalc`.
  `src/sunPanel.ts` shows it for the map center, e.g. "187° S · 28° up",
  "<1° up" under 1 degree,
  or "Sun is down" once its center is at or below the horizon (the same check shadows and routing use),
  updating every minute and whenever the map moves.
  The draggable day arc marks sunrise, sunset, and the current sun or moon.
  It covers the whole New York day in elapsed five-minute steps, including 23- and 25-hour days.
  Tap the date to edit it, "See daylight" at night to jump to solar noon, or "Now" to follow the clock.
  `src/departure.ts` holds the time shared by the panel, shadows, and routes.
- **Clouds** (`src/clouds.ts`):
  hourly `cloud_cover` (percent) from Open-Meteo's free forecast API (no key; 1 day back, 16 days ahead),
  shown in the sun panel for the departure hour, e.g. "85% clouds".
  At 80% or more (overcast skies cut direct sun almost entirely)
  the panel notes the lack of direct sun, and the route comparison warns that the difference may be smaller.
  Only the map center rounded to 0.1 degree (8 to 11 km) is sent, never the exact position.
  One fetch per rounded cell is cached in memory for an hour, so panning nearby doesn't refetch.
  If the departure is outside the forecast, or the app is offline or the fetch fails,
  no cloud line shows (a failure is logged once with `console.warn`, and retried after 5 minutes),
  and shadows and routing never wait on it.
  Cloud cover changes one choice: when every hour of a "Flexible by" window is forecast overcast,
  a later departure is suggested only if its share in the sun or shade is at least 10 percentage points larger than the first's.
- **Install:** `vite-plugin-pwa` provides the manifest (standalone, named `sunlight`),
  icons for Android and iOS (generated from `public/icon.svg` by `bun run generate-icons`,
  with a hash of each in its URL in the manifest and `index.html`, so installed apps and browser tabs get new ones;
  the sun in it is a photo by NASA's Solar Dynamics Observatory, in the public domain),
  and a service worker that precaches the app shell, including the same `public/icon.svg` used in the planner
  and the locally served DM Sans font (never `data/` or `version.json`, see "Deployment").
  At runtime it caches building, walking, and tree tiles (`CacheFirst`, 300 entries each, 90 days),
  their manifests and `data/sheds/sheds.json` (`NetworkFirst`, 3 s timeout),
  OpenFreeMap tiles (`CacheFirst`, 1,000 entries, 30 days; their URLs are versioned),
  and OpenFreeMap's style, sprites, and fonts (`StaleWhileRevalidate`).
  On the first visit, `src/firstView.ts` remembers early map and data requests until the service worker takes control.
  It fills any gaps in those runtime caches from the browser's HTTP cache when possible.
  `src/update.ts` registers it, and checks for a new version whenever the app comes to the foreground and every hour.
  Once one is installed, the app says "New version available." under the panels, with a "Reload" button;
  otherwise the new version waits until every open copy of the app is closed.

## Routing

Tap the map to set a destination, drag either marker, or pick an endpoint in the planner.
With an endpoint selected, `Enter` places it at the map center and `Escape` cancels.
Pin names come from nearby labels or a named street within 30 m.
Selecting an endpoint also opens a search of every city's places by name, including transit stops (`src/placeSearch.ts`,
from [`pipeline/PLACES.md`](pipeline/PLACES.md)): the words in any order, partly typed, and with a mistake in a longer one if nothing matches as it's spelled.
Subway stations come from the file that the map draws them from (`src/stationSearch.ts`), so they show at once, offline too, each with its lines in their colors, and in New York its neighborhood.
Many share a name (six are 86 St), so the start or destination then says the lines too: "86 St (4 5 6)".
Their names match however they're abbreviated ("14th street union square" is 14 St-Union Sq), numbers match whole,
and a line finds its stations, the nearest first ("L train", or "72 st 2" for one on that line).
Platforms of one name within 200 m are one result, and OpenStreetMap's copies are left out.
Commuter and intercity rail stations come from the city's list, each with its railway, such as LIRR, even beside a subway station of the same name.
The city nearest the start or the map's center comes first, and another's results say which city they're in, after its own.
One well known by just what was typed goes ahead of any here that aren't: from New York, "the white house" is the one in DC, not a building named after it.
A query can name the city, as in "union station, dc" (`src/citySearch.ts`), and landmarks are found by what people call them:
"the capitol building" is the United States Capitol.
What's on screen shows at once, and is all there is offline until the cities' lists are cached.
A query that starts with a house number, such as "350 5th ave" or "25-07 93 st queens", is also looked up as a street address (`src/addressSearch.ts`),
from the cities' own address points: the street's words spelled out or abbreviated, with or without a borough, zip code, or apartment.
The same address in several boroughs is listed for each, the nearest first.
Streets alone, without a number, aren't in it.
The query and pin coordinates stay on the device; searching downloads each city's list for one word's first two letters,
and for an address, the streets with one word's first three letters, or with one number, from the other cities only if it isn't in this one.
Suggestions show straight-line distances from the start for destinations, or from the map center for starts.
The start follows the map center until the first destination is chosen, or your location when tracking.
Picking a place by name moves the map to it, or to the whole walk once there are both ends, if they're near enough for one.
A move over 50 m replans the walk.
The location arrow replaces a dropped start while keeping the destination.
"Fit route" frames both walks in the visible space.
A tap on the map always sets the destination, or moves it.

On a phone, the planner is two rows (96 px) across the top of the screen, with the logo in the corner.
Before a walk they hold the destination, then the start, the sun and shade switch, and the sliders button.
With one, the first row holds both ends, swap, and clear, and the second the selected walk.
Tapping that walk switches to the other one, whose time it also shows.
Zoom buttons are hidden on small touchscreens, where pinching does the same.

The planner offers "More sun" (the default from October to April) and "More shade",
a detour slider (0% to 50%, default 15%) with a box to type a larger one, and a flexible departure window.
On a phone, the sliders button reveals the detour, the window, "Fit route", and "Sun & Shade".
When the preferred walk differs from the shortest, tap either result or the dashed alternative to switch instantly.
Each shows distance, minutes, and the share in sun or shade.
The minutes, and when a walk reaches each street's shade, use the visitor's own walking speed (`src/walkingSpeed.ts`),
which starts at 1.3 m/s and is learned from their location while the app is open and following it.
Stretches of 30 seconds count when they're at a walking pace (0.8 to 2.2 m/s) without a stop, such as at a light,
and the accelerometer feels steady steps all through (`src/pedometer.ts`, since browsers have no pedometer to ask).
iPhones ask permission for that when the location arrow is tapped once the location is known, so that the two questions never come together; without it, or without an accelerometer, the location alone decides.
Only the totals are kept, in the browser's own storage on the device.
The choice survives a clock refresh.
"Sun & Shade" (on by default) colors each edge of the selected route blue if at least half shaded, orange otherwise,
using the same time slices as its score.
Sidewalks are scored on their best side, stretch by stretch: along their line, and 0.8 m to each side of it,
taking the sunniest of the three in Sun mode and the shadiest in Shade mode.
Dots connect off-path pins to the walking graph without counting those gaps in the route.

- **Graph** (`src/walkTiles.ts`, `src/walkGraph.ts`):
  decodes `SLW1` walking tiles and stitches those covering both ends plus a margin
  (the larger of 300 m and 0.4 times the distance; walks over 6 km straight-line are refused).
  Start and end snap to the nearest edges within 250 m that join up, as the very nearest path can be cut off from the rest.
- **Cost** (`src/route.ts`): `length * (1 + w * shade)` in Sun mode,
  `length * (1 + w * (1 - shade))` in Shade mode.
  The walk starts at the chosen "Leave" time (now by default;
  changing it replans the route, and re-times the sun and shadows too).
  Shade comes from `shadedFraction` at the time you'd reach each edge, walking at 1.3 m/s,
  with one shadow index per 10 minutes of walking (at most 24).
  Each index has every building whose shadow (up to 1000 m) may reach an edge that a route within the detour can have got to by then
  (`StreetCover` and `usableEdges` in `src/streetCover.ts`, by strips 16 m wide along the shadows, from edges projected once per plan),
  and likewise every tree (from `data/trees/`, when it loads).
  A stretch in a building's shadow counts as fully shaded;
  elsewhere, a stretch under trees counts as the share of sun they block together on that date,
  `1 - product(1 - opacity)` (see "Leaves" below), so a bare tree in winter half shades it.
  Covered, tunnel, and indoor edges count as shaded,
  and so does a stretch under a sidewalk shed (from `data/sheds/`, when it loads, `src/sheds.ts`),
  by the length of the edge inside the shed's band, at any hour:
  the bands join each slice's building shadows.
  A shed file over two weeks old is left out.
  The worker reloads the file when its copy is over a day old, keeping the old copy if the reload fails,
  and after a failed load waits 5 minutes before fetching again.
  With the terrain (from `data/terrain/`, when it loads), shadows fall in 3D (see "In 3D, for routing" below):
  the worker reads the terrain tiles under the walk's area, whose lowest ground bounds how far shadows reach down onto it,
  and under every building and tree tile whose shadows can reach it, lengthened by their ground's drop to that lowest ground
  (`loadPlanTerrain`, `ReachTerrain` in `src/tileSource.ts`),
  and under both ends of every bridge the walk can use, however far, since a bridge's height comes from its ends.
- **Detour:** after the shortest route, `chooseRoute` tries a large `w`,
  then bisects `w` (at most 7 A* runs in all),
  keeping the route with the most sun or shade within the allowed detour.
  The walking distances from the start and to the end (`routeBounds`) rule out every edge
  that no route within the detour can take, and the distance to the end is the A* heuristic.
  When the large `w`'s route is too long, it also tries that `w` dropping each path as soon as it's too long to finish within the detour (`strict`),
  which finds routes right at the limit that the bisection stops short of.
  A detour over 50% has to be typed, and can make a walk of up to 9 km, or half again the shortest's length if that's more;
  the status says when that's less than was asked for.
  With a flexible window, which keeps more shadows in memory, a detour over 30% can make a walk of only up to 6.5 km.
  It also tries a much larger `w`, 100 instead of 4, since few such walks are worth it to a smaller one.
  More of it doesn't always lengthen a walk: one that reaches more sun only through more shade isn't taken.
- **Worker** (`src/routePlanner.ts`, `src/routeWorker.ts`): routing runs off the main thread,
  keeping only the newest request.
  With the sun down or no building data, it routes by length and says so.
  It keeps the last walk's graph, footprints, and ground, and its slices' shade while the departure, window, and detour stay the same (`PlanMemo`),
  so switching between Sun and Shade only searches again.
  It drops them after a minute without a request, since a 5 km walk's take 110 to 250 MB.
- **Flexible window.** "Flexible by" (Off, 1 h, 2 h, or 3 h, default Off) asks the worker for a `windowMs`.
  It tries a departure every 10 minutes from the "Leave" time through "Leave" plus the window,
  both ends included (13 departures for 2 h, up to 19 for 3 h),
  and the status reads "Comparing 13 times to leave…" while it works.
  Each departure is routed as above, and the best is the one whose route has the largest share in sun or shade,
  ties going to the earliest, and small gains too when it's overcast throughout (see "Clouds").
  The cards compare the walks at that time, and the status compares it to the first departure.
  With the shortest alternative selected, the status names its departure without recommending it.
  A sun-down slice counts as shade, so in Shade mode the best can be after sunset.
  When the best departure isn't the first, a "Use 2:10 pm" button sets "Leave" to it and "Flexible by" back to Off,
  which replans that one departure.
  The map's shadows and the sun panel keep following "Leave", so only that button moves them.
  The button hides when the route is cleared, replanned, or fails.
- **Credit:** one line at the foot of the sun panel, which reaches the bottom of the screen:
  the app's version, then "© OpenStreetMap", "© OpenMapTiles", and "OpenFreeMap", and "MTA" while Transit is on, each a link, always in view.
  Tapping the version opens it to the commit, and when that was committed (in the visitor's time zone and format),
  such as `v0.2.1 (8e2c48e, Dec 23, 2026, 3:37 PM)`
  (`version` in `package.json`, the short commit, and its time, all injected at build time by `define` in `vite.config.ts`;
  outside git the commit is `dev`, with no time).
- **Speed** (desktop, tiles loaded, the fastest of 3 runs, in June with tree shade, from 1 pm to 6 pm, before the ground's own shadow was added):
  a 2 km Midtown walk takes about 60 ms at 1 pm,
  a 5 km one 290 to 330 ms (flat: 210 to 240 ms), and its 2-hour window about 1.25 s (flat: 1.2 s).
  A 2-hour window across Morningside Park (835 m) on October 15 at 4 pm takes 85 ms.
  Planning a 5 km walk again takes about 25 ms after switching between Sun and Shade (50 ms with a 2-hour window),
  and 180 to 320 ms after changing the detour or the time.
  The ground's own shadow adds about 3% to a single 5 km evening walk's instructions, and 22% to its window's.
  Sheds add no measurable time (a 1.7 by 2.8 km box of Midtown holds 725 shed bands);
  reading the city's `sheds.json` once takes 10 to 20 ms.

## Shadows

### On the map

- **Tiles** (`src/tiles.ts`, `src/tileSource.ts`):
  `decodeTile` decodes `SLB2` tiles into flat typed arrays, read through `TileBuilding` views
  (about 370 KB for one of the densest tiles).
  The app loads `data/buildings/manifest.json`,
  then only the tiles and buildings whose shadows can reach the view (padded 10%),
  keeping 24 decoded tiles in memory.
  The route worker keeps 64 of each kind, enough for all the tiles a 5 km route's shade reaches.
  Tile URLs end in `?v=` plus a hash of the manifest,
  so a new data release never mixes with cached old tiles.
  A deploy that changes only the data release leaves the service worker as it was, so the app doesn't reload;
  instead each worker (`releaseSource`) checks the building, tree, and walking manifests again
  on its first request once its copy is an hour old (fetched with `no-cache`, and waited for),
  and a new version replaces the data and its decoded tiles at once,
  while a request already running finishes on the old copy.
  Each tile is checked against its manifest entry (address, building, tree, or node and edge counts,
  and the buildings' content bounds), and must decode:
  a tile from another release, fetched under an old `?v=` before the recheck
  (GitHub Pages ignores the query, and the manifest's 3 s timeout can serve the cached one),
  is dropped like a failed tile, and the manifest is checked again within a minute.
  What remains: the service worker still stores such a tile under the old URL until it ages out
  (unused, since it fails the same check), and a changed tile of exactly the same counts and bounds
  (e.g. one building's height corrected) passes, so one tile of the newer release can show
  for up to an hour.
  Rolling `data-release` back to an earlier tag would bring back that tag's version key,
  so a tile stored under it with the newer release's bytes would stay missing until it ages out.
- **Shadow layer** (`src/shadowLayer.ts`, `src/shadowWorker.ts`):
  a Web Worker turns every building and tree that can shade the view into triangles (`src/shadowMesh.ts`), without merging them:
  footprints, the shadow of each wall facing away from the sun (capped at 1,000 m), the hills' own shadow, and the crowns' shadows.
  It keeps only the newest request.
  A MapLibre custom layer (`src/shadowGl.ts`) draws them under the base style's buildings:
  into a single-channel texture with up to 10% extra margin on each side,
  keeping the darkest shade at each pixel, so overlaps aren't darker, then over the map.
  Below zoom 14 it leaves roofs clear, since the base map hardly draws buildings there and shaded roofs hid which streets are shaded.
  A pan within that margin slides the texture over the map and sharpens it on release.
  Larger pans start fetching the next area during the drag.
  The worker shares in-flight tile reads between requests and drops outdated work.
  The layer updates on release, as time changes, and after graphics context restoration.
  During a time drag, it finishes the frame in progress, then goes directly to the latest time.
  Hiding the app or switching off "Shadows" cancels pending work.
- **Shadow detail** (`shadowDetail` in `src/shadowProtocol.ts`) falls as the view, padded by 10%, widens:
  up to 3 square km (about zoom 14.5 on a phone), shadows land on the terrain;
  wider, they're as on flat ground; over 30 square km (about zoom 13), trees are left out;
  and over 160 (about zoom 11.7), nothing is drawn and the panel offers "Zoom in to see shadows".
  That button zooms in where the map is, or on the last place looked at if that spot has no data.
  It goes by area, not zoom, since a desktop window shows many times a phone's area.
  Working out a phone-sized view takes, on a desktop, 60 to 450 ms on the terrain at zoom 15,
  25 to 75 ms on flat ground at zoom 14, and 110 to 250 ms at zoom 13 with 65,000 to 109,000 trees
  (`src/shadowMesh.perf.ts`).
  The panel also says when shadow data is unavailable or some tiles failed to load.
- **Tree shade:** the same worker loads `data/trees/` (`src/treeTiles.ts`) and adds the shadows of the trees that reach the view.
  They're drawn in the same color as building shadows
  at 0.2 times the share of sun they block (building shadows are at 0.3):
  about 0.19 in full leaf and 0.1 under bare branches, so they're faint from late November to mid-April.
  The shadows follow the "Leave" date's leaves as well as its sun.
  Without tree data, only building shadows are drawn.
- **Sidewalk sheds** (`src/shedLayer.ts`): from zoom 15, the map draws each shed's band
  as a faint scaffolding-brown fill (0.3) with a thin edge, above the shadows and under the base map's buildings and labels.
  `data/sheds/sheds.json` loads the first time the map reaches zoom 15,
  and after a failed load the next view retries, at most once every 5 minutes.
  Like routing, it reloads the file daily for a page left open and drops a copy over two weeks old,
  so the map shows the sheds that routes count;
  without it (none deployed, offline, or over two weeks old), the map just has no sheds.
- **Local data:** the app reads what `pipeline/merge_cities.py` writes from one or more cities' builds
  (see [`pipeline/PHILLY.md`](pipeline/PHILLY.md)), not a build's own output:
  `mkdir -p public/data && ln -s ../../<merged>/buildings public/data/buildings`,
  and likewise `walk`, `trees`, `terrain`, and `decks`,
  and `public/data/sheds` for `.scratch/sheds/out`
  (`public/data/` is gitignored).

### Geometry

- **Projection** (`src/projection.ts`): local meters (x east, y north) around a reference point,
  equirectangular, accurate at walk scale.
- **Buildings** (`src/buildings.ts`): `Building` is footprint rings (`[lng, lat]`, outer ring then holes)
  plus `heightM`.
- **Shadow of a building** (`src/shadow.ts`):
  the footprint plus the quad each footprint edge sweeps,
  offset by `heightM / tan(altitude)` away from the sun,
  capped at 2,000 m (`maxShadowLengthM`) for a sun near the horizon.
  With the sun down (`altitudeDeg <= 0`) the result says everything is in shade.
  Courtyards are shaded only by their walls' shadows.
- **Shadow of a tree** (`src/treeShadow.ts`):
  the crown is an ellipsoid (radius, base, and top from the tree data),
  whose shadow is an ellipse drawn as a 12-sided polygon of the same area:
  centered `middle height / tan(altitude)` away from the sun from the trunk,
  the crown's radius across and `hypot(radius, half the crown's height / tan(altitude))` along,
  with the treetop's shadow capped like a building's.
  The trunk's shadow is left out.
  The polygon reaches up to 2.3% of `radius + shadow length` past the ellipse (about 27 m for a 20 m tree at a 1 degree sun),
  so the trees and tree tiles picked for an area (`treesForArea`, `treeReachManifest`) allow that much more.
- **Leaves** (`src/leaves.ts`): a crown in full leaf blocks 95% of direct sun,
  and a bare deciduous one 50% (Konarska et al. 2014 measured 95% to 99% and 48% to 60% for single urban trees).
  Deciduous leaf cover rises linearly from none on April 15 to full on June 4
  and falls from full on October 15 to none on November 25,
  from MODIS land-surface phenology at five tree-lined NYC neighborhoods
  and USA National Phenology Network observations of NYC's street-tree genera.
  Evergreens block 95% all year.
- **For drawing** (`src/shadowMesh.ts`, `src/landedShadow.ts`): on the terrain, the map draws the shadows routing computes, where they land.
  Each wall's shadow ends where the rays past its top meet the ground (`TerrainShadow.landingM`):
  at the wall's corners, every 15 m or less between them, and closer (halving spans over 3.6 m) where the ground bends the line,
  keeping only the points that move it more than 1 m.
  A tree's 12 corners each move along the shadow to where their ray, from where it grazes the crown, meets the ground.
  The hills' own shadow is sampled every 7 m over the view and traced into outlines placed within about 0.2 m,
  then simplified by 1 m, leaving out patches under 50 m²; it's drawn in the same shade as the buildings'.
  Where a ridge rises out of a building's shadow, the building's shadow stops there, and the ground behind is in the ridge's.
  A building or tree on unknown ground casts its flat shadow.
  Buildings' and trees' shadows are drawn on the ground or water under a bridge, but routing shades a deck at its own height.
  Working out where shadows land is most of an update's work (`src/shadowMesh.perf.ts`), which is why wider views are drawn as on flat ground.
  Tests compare the drawn shadow with `createShadowIndex`'s at random points over 2.5 m from an edge:
  all agree on rolling ground, and over 99.5% in Morningside.
- **For routing** (`src/shadowIndex.ts`):
  `createShadowIndex` builds a `flatbush` index of per-building shadows for one sun position,
  boxed in a frame turned along the shadows, so a low sun's long shadows on a diagonal stay narrow,
  and `shadedFraction(segment, index)` gives the exact fraction of a segment in shadow.
  A segment inside a building footprint counts as shaded (arcades, passages), unless the path is known to pass over the roof (see `HEADROOM_M` under "Decks").
  With trees, the index also holds each tree's shadow and opacity, with their boxes in the same frame in a grid (`BoxGrid` in `src/boxGrid.ts`),
  and tree-shaded stretches outside building shadows count by their opacity.
  A segment is clipped to a tree's flat shadow without making its 12-sided polygon:
  scaled by its half-axes, that is the same regular polygon for every tree and sun, so six pairs of parallel sides are enough (`treeShadowInterval`).
- **Blockers** (`Blocker` in `src/shadowIndex.ts`): a building that shaded all of an edge is tried first the next time that edge is asked for,
  since the sun moves only about 2.5 degrees in 10 minutes, and first for the next edge, which is usually beside it.
  When it still shades the whole stretch, the shade is 1 without a search.
  This never changes the result, except that a stretch wholly in buildings' shadow is exactly 1 under trees too.
- **In 3D, for routing** (`src/shadowIndex.ts`, `src/route.ts`): an index made with the ground (`terrain`)
  tests each stretch of an edge between its ground profile's breakpoints (see "Walk heights" under "Terrain data"),
  with the ground linear from one end of the stretch to the other.
  A building's roof is at its base (`buildingBases`) plus its height.
  A point is in its shadow when it is inside the footprint with the roof at least 2 m over it, or when its ray toward the sun crosses one of the footprint's walls below the roof,
  within the shadow length cap (`WallShadow`, `wallIntervals`).
  Along a stretch, where the ray crosses a wall's line, and how far away, are linear in the position on the stretch,
  so each wall shades one interval, found in closed form; every wall is tested, so a ring's winding doesn't matter.
  A tree's crown is the ellipsoid above, standing on the ground at its trunk:
  a point is under it when its ray toward the sun passes through the ellipsoid ahead of it, not behind, within the cap (`crownInterval`).
  The shaded points are the crown swept away from the sun, a convex set, so a stretch meets them in one interval,
  from conditions quadratic and linear in the position, in closed form.
  A tree whose ground is exactly that of both ends of the stretch is tested by its flat 12-sided polygon instead,
  so on level ground the result is the flat one.
  A building or tree whose ground isn't known, and a stretch whose ground isn't, get the flat shadow.
  Each building's box reaches along the shadows as far as its roof's ray can fall:
  down to the lowest ground of the walk's area (`floorM`), or if higher, the lowest terrain (less 0.25 m) in its footprint's box swept that far;
  each tree's likewise, from its top.
  Without the terrain, every result is the flat one to the bit.
- **The ground's own shadow, for routing** (`TerrainShadow` in `src/terrainShadow.ts`):
  a point is in it when its ray toward the sun passes more than 0.1 m under the terrain within the shadow length cap.
  The ray starts at the path's ground, or at the terrain where that's higher, so a bridge's deck is above the ground it crosses.
  Each block of 8 by 8 cells (about 29 m) is first checked as a whole:
  none of it is shaded when no slope within two blocks is as steep as the sun is high,
  and no block farther toward the sun is high enough.
  Only stretches in the other blocks are followed, sampled every half cell (about 1.8 m), with the shadow's edges placed by bisection.
  A ray moves on by half cells, or farther where it's too high over the ground to meet it sooner at the block's steepest slope,
  and skips the blocks and tiles it's wholly above.
  The shaded parts count fully, merged with the buildings', over the trees'.
  `loadPlanTerrain` also reads the terrain tiles high enough to shade the walk's area.
- **Tests in 3D** (`src/shadowIndex.terrain.test.ts`, `src/route.test.ts`): against a 3D reference
  (`pointInPrismShadow`, which clips the ray's track against the footprint; `pointUnderCrown`, which scales the crown to a sphere;
  `bisectedFraction`, which bisects each change of a sampled stretch), within 1e-6 of a stretch,
  for buildings on a plane, a slope, and a cliff, and trees on a slope.
  A 20 m building whose east wall stands at the top of a 25 m cliff shades a sun at 12.85 degrees out to 187.3 m (flat: 77.7 m);
  a 30 m building on a level pad above a plane falling 1 in 15 away from a sun at 14.11 degrees, 162.4 m (flat: 119.3 m).
  A bridge deck is shaded at its own height, not the river's below.
  On the real data (skipped without local tiles), points in Morningside and Riverside parks that only 3D shades are shaded,
  and points it leaves lit stay lit.
- **Tests:** rectangles, an L, a U, a courtyard, and a star under several suns,
  checked against a brute-force point-sampling reference (`src/shadowReference.ts`).
- **Speed** (`bun run perf`), for 5,000 buildings:
  index in about 35 ms, `shadedFraction` for 10,000 segments in about 90 ms.

## Building data

This and the sections after it describe New York's data.
Philadelphia's and DC's are each built from their own sources into the same formats, and all are joined into one set of tiles:
see [`pipeline/PHILLY.md`](pipeline/PHILLY.md).

`pipeline/` (Python, managed by `uv`) turns NYC Open Data's building footprints
(dataset `5zhs-2jue`, all five boroughs, about 1.08 million buildings)
into tiles; see [`pipeline/README.md`](pipeline/README.md) for how to run it,
the cleaning rules, and the exact format.

- **Heights:** `height_roof` (feet above ground) in meters, to the decimeter.
  Buildings with no known height (zero) and placeholder footprints are dropped.
- **Tiles:** zoom-15 Web Mercator tiles (about 925 m across in NYC), `15/<x>/<y>.bin`,
  each building in the one tile holding its bounding-box center,
  plus `manifest.json` listing every tile, its content bounds, and the largest overhang.
  It's served in columns, with the bounds rounded outward to 256 units (3.6 m),
  as are the other layers' (41 KB gzipped for all four, of all three cities).
- **Format (`SLB2`):** varint-encoded in columns, footprints simplified to 0.1 m
  and quantized to about 5.7 cm.
- **Size:** 1,063 tiles, 23.8 MB (17.7 MB gzipped), median tile 20 KB.
- **Check:** `check_tiles.py` decodes every tile and compares samples against the source.

Tiles are published as `buildings-tiles.tar.gz` on a GitHub release
(the first is `data-2026-11-28`), not committed.

## Walking data

`pipeline/walk_download.py` and `pipeline/walk_build.py` turn OpenStreetMap
(Geofabrik's New York State extract, clipped to NYC)
into a walking graph in the same zoom-15 tiles; see [`pipeline/WALK.md`](pipeline/WALK.md).

- **Walkable:** footways, paths, steps, plazas, and streets (walked along the centerline),
  minus motorways and anything closed to pedestrians, which is in a file of its own for the app to open.
  A street is dropped where its sidewalks are mapped separately,
  so routes follow the sidewalks, on the side of the street that suits them,
  and where that leaves a corner without a mapped crossing, the sidewalks are linked across it.
- **Graph:** about 843,000 nodes and 1,017,000 edges, each at most 50 m,
  with flags for crossings, sidewalks, covered ways, tunnels, indoor ways, bridges, plazas, and streets.
  Tiles stitch by node coordinates (format `SLW1`).
- **Size:** 1,107 tiles, 9.6 MB (6.8 MB gzipped).
- **Check:** `walk_check.py`; each borough is 93% to 99% connected,
  and Staten Island is separate (no walkway on the Verrazzano, ferries excluded).
- **Caching:** the download is skipped while the extract's MD5 is unchanged,
  and the build while its input, scripts, and options are unchanged (`--force` overrides).
- **License:** ODbL; an app that routes on it must visibly credit OpenStreetMap.

Tiles are published as `walk-tiles.tar.gz` on the same data release.

## Tree data

`pipeline/tree_download.py` and `pipeline/tree_build.py` turn NYC Parks' Forestry Tree Points
(dataset `hn5i-inap`, the live inventory, updated every two weeks)
into crowns in the same zoom-15 tiles,
and `pipeline/canopy_*.py` add the trees everywhere else (parks, backyards, and campuses),
found in NYC's 2017 LiDAR; see [`pipeline/TREES.md`](pipeline/TREES.md).

- **Inventoried trees:** standing trees only (not stumps or dead trees), with a trunk diameter:
  886,159, mostly street trees plus some in parks, 19,608 of them evergreen.
- **Crowns:** an ellipsoid from the trunk diameter and species,
  by the USDA Forest Service's Urban Tree Database equations for street trees measured in Queens
  (21 species, else the genus's, else a pooled fit): a radius, a base height, and a top height.
- **Trees from LiDAR:** 2,117,234 crowns the inventory doesn't have,
  split out of the canopy's heights where the city's 2017 land cover says there are trees, all taken as deciduous.
  The LiDAR shows 20,984 in Central Park, inventoried ones included; its Conservancy counts 18,000.
- **Format (`SLT2`):** trunk position to 23 cm, crown radius, base, and vertical extent in decimeters, and evergreen or not.
- **Size:** 1,116 tiles, 20.0 MB (15.0 MB gzipped), median tile 18 KB.
- **Cost** of the added trees: planning a walk through Central Park takes 1.4 to 2.1 times the instructions,
  and one by Morningside Park 1.1 times.
  A map view's tree shadows take 1.5 to 2.2 times as long, up to the 6,000 trees drawn.

Tiles are published as `tree-tiles.tar.gz` on the same data release.

## Terrain data

`pipeline/terrain_download.py` and `pipeline/terrain_build.py` turn NYC's 2017 LiDAR bare-earth elevation model
into ground elevations in the same zoom-15 tiles; see [`pipeline/TERRAIN.md`](pipeline/TERRAIN.md).
The app loads and decodes them (`src/terrainTiles.ts`), and the route and shadow workers cast their shadows on them in 3D
(see "In 3D, for routing" and "For drawing, on the terrain").

- **Format (`SLE1`):** 257 by 257 elevations in decimeters on the corners of 256 by 256 cells of 256 grid units (about 3.6 m),
  as planar residuals, so a tile's last row and column repeat its neighbors' first.
  The tile's `NODATA` samples (outside the DEM's coverage) are filled from the nearest sample that has data
  (breadth-first by steps along rows and columns, so the first to reach a sample wins a tie),
  so ground is never unknown inside a loaded tile; it's unknown (`NaN`) only outside the loaded tiles.
- **Decoding** (`decodeTerrainTile`): checks the magic, zoom 15, 257 samples per side, the count of samples,
  varints of at most 10 bytes, and every elevation in an `int16`.
  It also keeps the lowest and highest sample of each 8 by 8 block of cells (32 by 32 blocks, sharing edges).
  A tile is checked against the manifest's address, `minDm`, `maxDm`, and `noData` count like the other tiles,
  and loaded the same way (`loadTerrainData`: `?v=` hash, `TileCache`).
- **Ground** (`TerrainField`): `groundAt(X, Y)` is the bilinear elevation in meters at a world grid point
  (the same on both sides of a shared tile edge where the data is valid;
  a tile's filled `NODATA` areas may differ from its neighbor's),
  and `rangeIn(box)` bounds the ground in a box by the blocks it touches.
  `lowestIn(box)` is a cheaper lower bound for shadows' boxes: by blocks for a box of up to 16 blocks in a tile,
  else by superblocks of 4 by 4 blocks (about 116 m), kept per tile once first read.
  All three are clamped below at `GROUND_FLOOR_M` (-1 m), the 0.01th percentile of the terrain at the nodes
  of every walking edge that isn't a bridge, tunnel, indoor, covered, or an elevator, rounded down to a meter,
  since the tiles' river surfaces and bottoms read down to -15 m.
  The minimum, -10.5 m, is not used: it is a construction pit in the 2017 LiDAR around the Perelman Performing Arts Center.
- **Building bases** (`buildingBases` in `src/ground.ts`): the ground under each building of a decoded tile
  is the mean of the terrain's `groundAt` at every vertex of its outer ring
  (each polygon of a multi-polygon building is its own building in a decoded tile, so it gets its own base; not the city's `ground_elevation`,
  which differs from that mean by 0.13 m at the median and 1.4 m at the 99th percentile, as an absolute difference).
  It is `NaN` when a vertex is outside the loaded terrain, and every consumer treats `NaN` as flat ground.
  Bases are a `Float32Array` per tile, cached per terrain field.
- **Tree bases** (`treeBases`): the terrain at each trunk, `NaN` outside the loaded terrain, cached the same way.
- **Walk heights** (`WalkGround`, `walkGroundFor` in `src/ground.ts`): a non-bridge node is at the terrain.
  A bridge takes no height from the terrain below it (a river reads down to -15 m):
  in each maximal chain of `bridge` edges, the nodes that also touch a non-bridge edge are its ends and get the terrain,
  and every other node of the chain gets a height linear in walked distance between the two ends that bracket it
  (each end reaches only its own stretch, not past another end with known ground),
  or its one known end's height when the chain is cut by the graph's border.
  A chain with no end on known terrain is `NaN`.
  A node or edge added since the `WalkGround` was made throws a `RangeError`, rather than reading the terrain under a bridge.
  An edge's `profile` is made the first time it is asked for:
  a bridge edge is linear between its nodes' heights, or follows the deck between them, by the same grade as above,
  and any other edge is the terrain sampled at the polyline's vertices and wherever it crosses a cell column or row line (cells are about 3.6 m),
  where the bilinear ground between two samples is a quadratic of the distance, not a line (the `col * row` term),
  so each piece's midpoint is sampled too and the piece split again until the midpoint is within 0.05 m of its chord.
  Douglas-Peucker then cuts the samples down with the other 0.20 m, so the profile stays within 0.25 m (`PROFILE_TOLERANCE_M`) of `groundAt` all along the edge
  (apart from the `GROUND_FLOOR_M` clamp, which only bends the ground over water), and a uniform slope keeps its two end points.
  An edge that leaves the loaded terrain has an all-`NaN` profile.
  `heightAlong` reads a profile at a distance.
  The walks' chains and ends are those of the graph when `WalkGround` is made, so `walkGroundFor` makes it again after `addEndpoints` grew the graph.
  The tiles flag the High Line and the Riverside Drive Viaduct `bridge`, so they are chains too;
  the High Line's many stairs and elevators down to the street are ends.
  With the deck data (see "Decks"), a node that steps or an elevator reach takes its deck's height instead,
  and so does a node between ends when that's within 2 m plus 12% of the walked distance of its nearest end's height,
  and any node less than 4 m under one, which leaves no room to walk beneath,
  so that a path under a highway isn't put on it.
  A bridge's walk is always on a footbridge that's there, since many footbridges' heights are guesses.
  From those, the walk is followed along the decks by the same grade, but not over stairs:
  bridges are often mapped as `bridge` only from where their deck is already high, so this raises their ends, and the approaches past them.
  Last, a bridge's node up to 10 m under a road's deck is put on it, without following it on:
  beside a street over a cutting, the terrain already dips into it.
  Routing reads the building bases and the walks' ground; nothing reads `treeBases` yet
  (the tile search uses them; the shadow index reads the ground at each trunk itself, since a route's trees come without their tile).
  Cost (`src/ground.perf.ts`, `bun run perf`): the bases of the densest Midtown building tile (1,460 buildings) take about 1.1 ms;
  in the 5 km Midtown area (33,059 edges), the bridge chains take about 1 ms and every edge's profile 160 ms
  (4.8 microseconds an edge, 2.3 breakpoints an edge).
  A route pays that per-edge cost only for the distinct edges its search reaches, since a profile is made when first asked for and cached.
- **Size:** 1,108 tiles, 73.5 MB (22.3 MB gzipped), median tile 66 KB (22 KB gzipped).
  Decoding takes about 0.9 ms at the median tile and 1.1 ms with `NODATA` to fill (`bun run perf`).

Tiles are published as `terrain-tiles.tar.gz` on the same data release.

## Decks

`pipeline/deck_build.py` turns the city's outlines of bridges, viaducts, and elevated stations,
and the heights it surveyed along them, into `decks.json`, and `pipeline/deckformat.py` cuts that into tiles; see [`pipeline/DECKS.md`](pipeline/DECKS.md).
`src/decks.ts` reads them.

- **Decks:** flat pieces, each with an outline, a kind (road, rail, foot, or beam), the elevation of its surface, and that of the ground under it.
  A road or rail deck is taken to be 2 m thick, and a footbridge 1 m.
  A beam is a block of what stands over a big bridge's walkway: its towers, trusses, and higher decks.
  It has its own bottom, and isn't walked on or drawn over the ground.
- **Shade for routing** (`deckIntervals` in `src/shadowIndex.ts`): a deck is a slab in the air, so the ray toward the sun must cross
  its underside or one of its sides. Only a path below the underside is shaded, so a walk on a deck isn't shaded by it.
  Nor is it by a building under the deck: a footprint shades a path through it only when the roof is at least 2 m over the path (`HEADROOM_M`).
  Decks count fully, merged with the buildings' shadows. Rail decks do too, though open tracks let some sun through.
- **Shade on the map** (`addDeckShadows` in `src/shadowMesh.ts`): the underside, moved along the shadows to where it lands,
  and from there out to where the surface does.
  With the underside's shadow past the 1,000 m cap, there is none.
  The map draws roads and footbridges over the ground, so the shade beneath those, and the buildings under them, are taken away;
  tracks are thin lines with the street in view under them, so their shade stays, as beams' does.
  A higher deck's shadow on a lower road or footbridge is then added, where it falls at that one's height (`addDeckSurfaces`).
- **Loading** (`DeckSource`): the index first, then the zoom-12 tiles with a deck within 1,000 m, the longest shadow drawn,
  of the view or of the streets a route can use, whichever way the sun is.
  A route waits for all of them. One that fails is counted as missing, like a building tile, and tried again the next time.
  Loaded decks are kept, in the index's order whatever order they came in,
  and are the same object until more load, since a route's kept ground and shade are for that object.
- **Without the index**, decks cast no shade, and bridges take their ends' heights.
  Without the terrain, or where a path's height isn't known, decks don't shade routes, since it can't be told if the path is on one.
- **Tests** (`src/decks.test.ts`): against a brute-force ray and slab test, for routes and for the map.
- **Size:** 41,314 pieces in the three cities, in 51 tiles, about 730 KB gzipped in all.
- **Speed:** around the Queensboro Bridge, which has the most beams, the map's deck shade takes up to about 0.25 s, from 0.03 s without them.

## Shed data

`pipeline/shed_build.py` turns DOB's active sidewalk shed permits
(DOB NOW: Build, Approved Permits, `rbx6-tga4`, updated daily)
into bands over the sidewalks in front of those buildings; see [`pipeline/SHEDS.md`](pipeline/SHEDS.md).

- **Sheds:** permits for a "Sidewalk Shed", issued and not expired:
  6,300 buildings on 2026-11-28, found by BIN in the building footprints
  (a permit's latitude and longitude is an address point in the street, too rough to place it).
- **Bands:** each side of the footprint with a sidewalk within 5 m of the wall
  gets a band 5 m deep along it, less the footprint;
  permits don't say which sides a shed runs along, so it covers all of them.
  4,773 sheds faced a mapped sidewalk.
- **Freshness:** sheds change weekly, so they aren't in the data release:
  CI rebuilds `sheds.json` on every deploy and once a day (see "Deployment"),
  and keeps the last good one on the data release as a fallback.
- **Size:** one file for the city, 291 KB (104 KB gzipped).

## Development

Packages and scripts run with `bun`
(`bun run test`, not `bun test`, which is Bun's own test runner).

- `bun run build`: typecheck, then build to `dist/`.
- `bun run typecheck`: `tsc --noEmit` for the app (`tsconfig.json`, without Node's types),
  then for the config files, which run in Node (`tsconfig.node.json`).
- `bun run test`: unit tests with `vitest`, only `src/**/*.test.ts` (`vitest.config.ts`).
  Tests on real data (`readLocalData` in `src/localTiles.ts`) read `$SUNLIGHT_DATA_DIR/<kind>/`
  (CI sets it to the downloaded `public/data`) or else `public/data/<kind>/`, and skip without it.
- `bun run perf`: shadow timings (`src/**/*.perf.ts`, `vitest.perf.config.ts`).

## Deployment

`.github/workflows/pages.yml` installs with `bun` (caching its package downloads, keyed on `bun.lock`), then typechecks, tests, builds, and deploys to GitHub Pages
on every push to `main`, served under `/sunlight/`.
Before building, it downloads the data release named in `data-release`
(`buildings-tiles.tar.gz`, `walk-tiles.tar.gz`, `tree-tiles.tar.gz`, `terrain-tiles.tar.gz`, `decks.tar.gz`, and `places.tar.gz`)
into `public/data/buildings/`, `public/data/walk/`, `public/data/trees/`, `public/data/terrain/`, `public/data/decks/`, and `public/data/places/`, cached in CI by that tag.
Then it builds `public/data/sheds/sheds.json` from that day's shed permits (`pipeline/shed_build.py`, with `uv`);
on `main`, once typecheck, tests, and the build pass, a separate job (the only one that can write to the release)
uploads that `sheds.json` to the data release, replacing the last one without a gap.
If the build fails, the deploy ships that saved copy instead, or no sheds if there is none.
It also runs every day at 11:23 UTC, so the sheds stay current without a new data release.
On a push (not the daily or manual runs), the first step refuses a `package.json` `version` that is already live:
it reads `version.json` (`{"version", "commit"}`, emitted by the build and never cached by the service worker)
from the live site, and fails with a message to bump `version`
unless the live commit is this one, or the site has no `version.json` yet.
The repo's Pages source is set to "GitHub Actions",
and the app is live at <https://kkysen.github.io/sunlight/>.
