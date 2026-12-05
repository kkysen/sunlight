# sunlight

Walking directions that pick the sunny side of the street, or the shady one.

In winter, `sunlight` finds the walking route with the most direct sun;
in summer, the route with the most shade.
It starts with New York City,
where open data gives the height of every building.

See [`plan.md`](plan.md) for how it will work and what's next,
and [`spec.md`](spec.md) for what's currently implemented.

## Releasing

Bump `version` in `package.json` before pushing to `main`:
the app shows it in the map's attribution,
and CI refuses a push whose version is already live.

## License

[MIT](LICENSE)
