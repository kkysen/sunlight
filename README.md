# sunlight

Walking directions that pick the sunny side of the street, or the shady one.

In winter, `sunlight` finds the walking route with the most direct sun;
in summer, the route with the most shade.
It starts with New York City,
where open data gives the height of every building.

See [`plan.md`](plan.md) for how it will work and what's next,
and [`spec.md`](spec.md) for what's currently implemented.

## Using the map

- Pan to put the green dot at your start, or use the location arrow.
  Tap a destination, drag either pin, or select a row in the planner to search for places in the current map view.
  With the map focused, the arrow keys pan and `Enter` places the selected pin at the center.
- Choose **More sun** or **More shade** (the sun and the umbrella on a phone).
  The walk is orange where it's mostly sunny and blue where it's mostly shady.
  Tap the result or the dashed line to compare it with the shortest walk.
  Dots between a pin and the nearest path are outside the measured walk.
- Drag the sun or moon to change the time, tap the date to plan another day, or tap **Now** to follow the clock.
  All times are in New York.
  On a phone, the sliders button opens the detour, flexible departure, and route color settings.
- Tap the map again to move the destination, or **×** to clear the walk. Panning and zooming never move a pin.
  **Transit** shows the subway in its line colors at any zoom, and bus stops and entrances up close.
  **NYC** shows all five boroughs.

## Releasing

Bump `version` in `package.json` before pushing to `main`:
the app shows it in the map's attribution,
and CI refuses a push whose version is already live.

## License

[MIT](LICENSE)
