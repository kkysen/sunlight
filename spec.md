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
  Map controls stay clear of the notch and home indicator (safe-area insets).
- **Location:** MapLibre's `GeolocateControl`, with high accuracy,
  starts tracking you as soon as the map loads.
- **Sun** (`src/sun.ts`):
  `sunPosition(date, lat, lng)` gives the sun's azimuth
  (compass degrees, 0 = north, clockwise) and altitude (degrees above the horizon),
  from `suncalc`.
  `src/sunPanel.ts` shows it for the map center, e.g. "Sun: 187° S, 28° up",
  "<1° up" under 1 degree,
  or "Sun is down" once its top edge has set (center below -0.27 degrees),
  updating every minute and whenever the map moves.
- **Install:** `vite-plugin-pwa` provides the manifest (standalone, named `sunlight`),
  icons for Android and iOS (generated from `public/icon.svg` by `bun run generate-icons`),
  and a service worker that caches the app shell only, not map tiles.
  `src/main.ts` registers it, checks for a new version whenever the app comes to the foreground and every hour,
  and reloads into a new version once it's installed.

## Development

Packages and scripts run with `bun`
(`bun run test`, not `bun test`, which is Bun's own test runner).

- `bun run build`: typecheck, then build to `dist/`.
- `bun run typecheck`: `tsc --noEmit`.
- `bun run test`: unit tests with `vitest`, only `src/**/*.test.ts` (`vitest.config.ts`).

## Deployment

`.github/workflows/pages.yml` installs with `bun`, then typechecks, tests, builds, and deploys to GitHub Pages
on every push to `main`, served under `/sunlight/`.
The repo's Pages source is set to "GitHub Actions",
and the app is live at <https://kkysen.github.io/sunlight/>.
