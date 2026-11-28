# sunlight

Walking directions that pick the sunny side of the street, or the shady one.

In winter, `sunlight` finds the walking route with the most direct sun;
in summer, the route with the most shade.
It starts with New York City,
where open data gives the height of every building.

## How it works

1. **Sun position.**
   For the time you'll be walking,
   compute the sun's azimuth and altitude at your location (`suncalc`).
2. **Shadows.**
   Each building is its footprint extruded to its roof height
   (NYC Open Data building footprints).
   Its shadow on the ground is the footprint swept away from the sun
   by `height / tan(altitude)`.
3. **Street network.**
   Walkable ways (sidewalks, footpaths, crossings, and park paths) from OpenStreetMap,
   split into short segments.
4. **Scoring.**
   For each segment, the fraction of its length in shadow at the time you'd reach it.
5. **Routing.**
   A* over that graph, with cost `length * (1 + w * shade)` in sun mode
   or `length * (1 + w * sun)` in shade mode,
   where `w` sets how much farther you're willing to walk for it.

Shadows are computed in the browser, only for the area around your route,
so the app is just static files with no server.

## Plan

- **App:** a progressive web app (PWA) in TypeScript with MapLibre GL JS,
  installable from the browser on Android and iOS,
  hosted on GitHub Pages.
- **Data pipeline:** a script that turns NYC building footprints and an OpenStreetMap extract
  into small tiles of buildings and walking graph,
  served next to the app.
- **Later:** street trees (summer shade only, since bare branches barely block winter sun),
  sidewalk sheds,
  cloud cover from Open-Meteo,
  and a time slider for the shadow map.
