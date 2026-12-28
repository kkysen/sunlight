import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { defineConfig, type Plugin } from "vite";
import { VitePWA } from "vite-plugin-pwa";

const THEME_COLOR = "#fffdf8";

const VERSION = (JSON.parse(readFileSync("package.json", "utf8")) as { version: string }).version;

/** The full commit being built: `$GITHUB_SHA` in CI, else `HEAD`, else `undefined` (no git). */
function fullCommit(): string | undefined {
  const fromCi = process.env["GITHUB_SHA"];
  if (fromCi !== undefined && fromCi !== "") return fromCi;
  try {
    return execSync("git rev-parse HEAD", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

const COMMIT = fullCommit();

/**
 * When `HEAD` was committed, such as `2026-12-23T15:37:00-05:00`, or `undefined` (no git).
 * Not when it was built: the daily deploy for the sheds would then change the app, and offer a new version, every day.
 */
function commitTime(): string | undefined {
  try {
    return execSync("git show -s --format=%cI HEAD", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

/**
 * An icon's URL, with a hash of the icon, since Chrome only updates an installed app's icon if its URL changes,
 * and browsers keep showing the tab icon they saved for a URL.
 */
function iconUrl(name: string): string {
  const hash = createHash("sha256").update(readFileSync(`public/${name}`)).digest("hex");
  return `${name}?v=${hash.slice(0, 16)}`;
}

/** Give the app logo and icon links in `index.html` the same {@link iconUrl}s. */
function versionIconLinks(): Plugin {
  return {
    name: "sunlight-version-icon-links",
    apply: "build",
    transformIndexHtml(html) {
      return html.replace(/((?:href|src)="\/sunlight\/)(icon\.svg|favicon\.ico|apple-touch-icon-180x180\.png)"/g,
        (_link, start: string, name: string) => `${start}${iconUrl(name)}"`);
    },
  };
}

/**
 * Emits `version.json` at the site root, which CI reads from the live site
 * to refuse a push to `main` that didn't bump `version` in `package.json`.
 * The service worker neither precaches nor caches it (see `workbox` below).
 */
function versionFile(): Plugin {
  return {
    name: "sunlight-version-file",
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "version.json",
        source: `${JSON.stringify({ version: VERSION, commit: COMMIT ?? "dev" })}\n`,
      });
    },
  };
}

export default defineConfig({
  base: "/sunlight/",
  // Shown in the map's attribution control (`src/map.ts`).
  define: {
    __APP_VERSION__: JSON.stringify(VERSION),
    __APP_COMMIT__: JSON.stringify(COMMIT === undefined ? "dev" : COMMIT.slice(0, 7)),
    __APP_COMMIT_TIME__: JSON.stringify(commitTime() ?? ""),
  },
  build: {
    // MapLibre GL JS alone is about 1 MB minified.
    chunkSizeWarningLimit: 1500,
  },
  // Workers are started as module workers (`{ type: "module" }`), MapLibre's included.
  worker: { format: "es" },
  plugins: [
    versionFile(),
    versionIconLinks(),
    VitePWA({
      // `src/update.ts` registers the service worker, and offers new versions.
      injectRegister: false,
      // `globPatterns` already precaches the icons.
      includeManifestIcons: false,
      manifest: {
        id: "/sunlight/",
        name: "Sunlight",
        short_name: "Sunlight",
        description: "Walk in the sun or the shade in New York City, Philadelphia, and Washington, DC.",
        display: "standalone",
        orientation: "any",
        theme_color: THEME_COLOR,
        background_color: THEME_COLOR,
        start_url: ".",
        scope: ".",
        icons: [
          { src: iconUrl("pwa-64x64.png"), sizes: "64x64", type: "image/png" },
          { src: iconUrl("pwa-192x192.png"), sizes: "192x192", type: "image/png" },
          { src: iconUrl("pwa-512x512.png"), sizes: "512x512", type: "image/png" },
          {
            src: iconUrl("maskable-icon-512x512.png"),
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
      },
      workbox: {
        // So the tiles loaded on the first visit are cached, not just those after the app is reopened.
        clientsClaim: true,
        // Precache the app shell only. The building data (about 38 MB) is cached at runtime,
        // tile by tile, as the map needs it.
        // `version.json` isn't matched, and no runtime route below matches it either,
        // so its fetches always reach the server.
        globPatterns: ["**/*.{js,css,html,svg,png,ico,woff2,webmanifest,geojson}"],
        globIgnores: ["data/**"],
        // The precache has the plain icon filenames. The page and manifest use versioned URLs.
        // Data tiles are runtime-cached separately, with their full versioned URLs.
        ignoreURLParametersMatching: [/^utm_/, /^fbclid$/, /^v$/],
        maximumFileSizeToCacheInBytes: 3 * 1024 * 1024,
        navigateFallback: "index.html",
        runtimeCaching: [
          {
            // Building tiles. Their URLs carry `?v=` and a hash of the manifest,
            // so a cached tile never goes stale: a new data release fetches new URLs
            // (once the workers recheck the manifest, see `releaseSource` in `src/tileSource.ts`),
            // and the old entries age out of the limits below.
            // 300 tiles is about 6 MB at the median tile (24 MB at the densest),
            // far more than a walking area.
            urlPattern: /\/data\/buildings\/15\/\d+\/\d+\.bin(\?|$)/,
            handler: "CacheFirst",
            options: {
              cacheName: "sunlight-building-tiles",
              expiration: {
                maxEntries: 300,
                maxAgeSeconds: 90 * 24 * 60 * 60,
                purgeOnQuotaError: true,
              },
              cacheableResponse: { statuses: [200] },
            },
          },
          {
            // The manifest names the current data release, so try the network first,
            // falling back to the cached one offline or on a slow connection.
            urlPattern: /\/data\/buildings\/manifest\.json$/,
            handler: "NetworkFirst",
            options: {
              cacheName: "sunlight-building-manifest",
              networkTimeoutSeconds: 3,
              expiration: { maxEntries: 1 },
              cacheableResponse: { statuses: [200] },
            },
          },
          {
            // Walking graph tiles, versioned like the building tiles.
            // 300 tiles is about 3 MB at the median tile, far more than a walk's area.
            urlPattern: /\/data\/walk\/15\/\d+\/\d+\.bin(\?|$)/,
            handler: "CacheFirst",
            options: {
              cacheName: "sunlight-walk-tiles",
              expiration: {
                maxEntries: 300,
                maxAgeSeconds: 90 * 24 * 60 * 60,
                purgeOnQuotaError: true,
              },
              cacheableResponse: { statuses: [200] },
            },
          },
          {
            urlPattern: /\/data\/walk\/manifest\.json$/,
            handler: "NetworkFirst",
            options: {
              cacheName: "sunlight-walk-manifest",
              networkTimeoutSeconds: 3,
              expiration: { maxEntries: 1 },
              cacheableResponse: { statuses: [200] },
            },
          },
          {
            // The closed areas, versioned like the building tiles: two releases' worth.
            urlPattern: /\/data\/walk\/closed\.json\?v=/,
            handler: "CacheFirst",
            options: {
              cacheName: "sunlight-closed-areas",
              expiration: { maxEntries: 2, maxAgeSeconds: 90 * 24 * 60 * 60, purgeOnQuotaError: true },
              cacheableResponse: { statuses: [200] },
            },
          },
          {
            // Street-tree tiles, versioned like the building tiles.
            // 300 tiles is about 5 MB at the median tile.
            urlPattern: /\/data\/trees\/15\/\d+\/\d+\.bin(\?|$)/,
            handler: "CacheFirst",
            options: {
              cacheName: "sunlight-tree-tiles",
              expiration: {
                maxEntries: 300,
                maxAgeSeconds: 90 * 24 * 60 * 60,
                purgeOnQuotaError: true,
              },
              cacheableResponse: { statuses: [200] },
            },
          },
          {
            urlPattern: /\/data\/trees\/manifest\.json$/,
            handler: "NetworkFirst",
            options: {
              cacheName: "sunlight-tree-manifest",
              networkTimeoutSeconds: 3,
              expiration: { maxEntries: 1 },
              cacheableResponse: { statuses: [200] },
            },
          },
          {
            // Terrain tiles (`SLE1`), versioned like the building tiles.
            // 200 tiles is about 13 MB at the median tile.
            urlPattern: /\/data\/terrain\/15\/\d+\/\d+\.bin(\?|$)/,
            handler: "CacheFirst",
            options: {
              cacheName: "sunlight-terrain-tiles",
              expiration: {
                maxEntries: 200,
                maxAgeSeconds: 90 * 24 * 60 * 60,
                purgeOnQuotaError: true,
              },
              cacheableResponse: { statuses: [200] },
            },
          },
          {
            urlPattern: /\/data\/terrain\/manifest\.json$/,
            handler: "NetworkFirst",
            options: {
              cacheName: "sunlight-terrain-manifest",
              networkTimeoutSeconds: 3,
              expiration: { maxEntries: 1 },
              cacheableResponse: { statuses: [200] },
            },
          },
          {
            // The decks of viaducts and bridges, versioned like the building tiles, but at zoom 12.
            // There are 44 tiles in all, 2 MB, so this holds two releases.
            urlPattern: /\/data\/decks\/12\/\d+\/\d+\.json(\?|$)/,
            handler: "CacheFirst",
            options: {
              cacheName: "sunlight-deck-tiles",
              expiration: {
                maxEntries: 100,
                maxAgeSeconds: 90 * 24 * 60 * 60,
                purgeOnQuotaError: true,
              },
              cacheableResponse: { statuses: [200] },
            },
          },
          {
            urlPattern: /\/data\/decks\/index\.json$/,
            handler: "NetworkFirst",
            options: {
              cacheName: "sunlight-deck-index",
              networkTimeoutSeconds: 3,
              expiration: { maxEntries: 1 },
              cacheableResponse: { statuses: [200] },
            },
          },
          {
            // The lists of places and addresses searched before, versioned like the building tiles.
            urlPattern: /\/data\/places\/[\w-]+\/\w+\.json\?v=/,
            handler: "CacheFirst",
            options: {
              cacheName: "sunlight-places",
              expiration: { maxEntries: 200, maxAgeSeconds: 90 * 24 * 60 * 60, purgeOnQuotaError: true },
              cacheableResponse: { statuses: [200] },
            },
          },
          {
            urlPattern: /\/data\/places\/[\w-]+\/manifest\.json$/,
            handler: "NetworkFirst",
            options: {
              cacheName: "sunlight-places-manifest",
              networkTimeoutSeconds: 3,
              expiration: { maxEntries: 4 },
              cacheableResponse: { statuses: [200] },
            },
          },
          {
            // Sidewalk sheds, rebuilt daily: the newest copy, or the last one offline
            // (which the app ignores once it's two weeks old).
            urlPattern: /\/data\/sheds\/sheds\.json$/,
            handler: "NetworkFirst",
            options: {
              cacheName: "sunlight-sheds",
              networkTimeoutSeconds: 3,
              expiration: { maxEntries: 1 },
              cacheableResponse: { statuses: [200] },
            },
          },
          {
            // OpenFreeMap's map tiles, so places seen before work offline.
            // Their paths include the data version (`/planet/<version>/z/x/y.pbf`),
            // so they never change and need no revalidation.
            urlPattern: /^https:\/\/tiles\.openfreemap\.org\/.+\/\d+\/\d+\/\d+\.(pbf|png)$/,
            handler: "CacheFirst",
            options: {
              cacheName: "openfreemap-tiles",
              expiration: {
                maxEntries: 1000,
                maxAgeSeconds: 30 * 24 * 60 * 60,
                purgeOnQuotaError: true,
              },
              cacheableResponse: { statuses: [200] },
            },
          },
          {
            // OpenFreeMap's style, TileJSON, sprites, and fonts, which do change:
            // use the cached copy right away and refresh it in the background.
            urlPattern: /^https:\/\/tiles\.openfreemap\.org\//,
            handler: "StaleWhileRevalidate",
            options: {
              cacheName: "openfreemap-style",
              expiration: {
                maxEntries: 200,
                maxAgeSeconds: 30 * 24 * 60 * 60,
                purgeOnQuotaError: true,
              },
              cacheableResponse: { statuses: [200] },
            },
          },
        ],
      },
    }),
  ],
});
