# Spec

What's currently implemented.
What's planned but not built yet lives in [`plan.md`](plan.md).

## App

A progressive web app in vanilla TypeScript (`strict`), built with Vite,
using MapLibre GL JS.

- **Map** (`src/map.ts`):
  full screen, opening on all five boroughs of NYC,
  with the free OpenFreeMap "liberty" base style (no API key).
  Pitch is fixed at 0 (flat).
- **Location:** MapLibre's `GeolocateControl`, tracking you with high accuracy.
- **Sun** (`src/sun.ts`):
  `sunPosition(date, lat, lng)` gives the sun's azimuth
  (compass degrees, 0 = north, clockwise) and altitude (degrees above the horizon),
  from `suncalc`.
  `src/sunPanel.ts` shows it for the map center, e.g. "Sun: 187° S, 28° up",
  or "Sun is down",
  updating every minute and whenever the map moves.
- **Install:** `vite-plugin-pwa` provides the manifest (standalone, named `sunlight`),
  icons for Android and iOS (generated from `public/icon.svg` by `bun run generate-icons`),
  and a service worker that caches the app shell only, not map tiles.

## Development

Packages and scripts run with `bun`
(`bun run test`, not `bun test`, which is Bun's own test runner).

- `bun run build`: typecheck, then build to `dist/`.
- `bun run typecheck`: `tsc --noEmit`.
- `bun run test`: unit tests with `vitest` (`src/sun.test.ts`).

## Deployment

`.github/workflows/pages.yml` installs with `bun`, then typechecks, tests, builds, and deploys to GitHub Pages
on every push to `main`, served under `/sunlight/`.
The repo's Pages source is set to "GitHub Actions",
and the app is live at <https://kkysen.github.io/sunlight/>.
