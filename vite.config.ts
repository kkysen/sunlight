import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";

const THEME_COLOR = "#1d4e89";

export default defineConfig({
  base: "/sunlight/",
  build: {
    // MapLibre GL JS alone is about 1 MB minified.
    chunkSizeWarningLimit: 1500,
  },
  // Workers are started as module workers (`{ type: "module" }`), MapLibre's included.
  worker: { format: "es" },
  plugins: [
    VitePWA({
      registerType: "autoUpdate",
      injectRegister: false,
      // `globPatterns` already precaches the icons.
      includeManifestIcons: false,
      manifest: {
        id: "/sunlight/",
        name: "sunlight",
        short_name: "sunlight",
        description: "Walk in the sun or the shade in New York City.",
        display: "standalone",
        orientation: "any",
        theme_color: THEME_COLOR,
        background_color: THEME_COLOR,
        start_url: ".",
        scope: ".",
        icons: [
          { src: "pwa-64x64.png", sizes: "64x64", type: "image/png" },
          { src: "pwa-192x192.png", sizes: "192x192", type: "image/png" },
          { src: "pwa-512x512.png", sizes: "512x512", type: "image/png" },
          {
            src: "maskable-icon-512x512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
      },
      workbox: {
        // `registerType: "autoUpdate"` only turns these on with the plugin's own registration,
        // not with `injectRegister: false`. Without them a new version waits
        // until every open copy of the app is closed, which an installed app rarely is,
        // so `src/main.ts` never saw it activate and never reloaded into it.
        skipWaiting: true,
        clientsClaim: true,
        // Precache the app shell only. The building data (about 28 MB) is cached at runtime,
        // tile by tile, as the map needs it.
        globPatterns: ["**/*.{js,css,html,svg,png,ico,webmanifest}"],
        globIgnores: ["data/**"],
        maximumFileSizeToCacheInBytes: 3 * 1024 * 1024,
        navigateFallback: "index.html",
        runtimeCaching: [
          {
            // Building tiles. Their URLs carry `?v=` and a hash of the manifest,
            // so a cached tile never goes stale: a new data release fetches new URLs
            // (once the workers recheck the manifest, see `releaseSource` in `src/tileSource.ts`),
            // and the old entries age out of the limits below.
            // 300 tiles is about 8 MB at the median tile (25 MB at the densest),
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
            // Street-tree tiles, versioned like the building tiles.
            // 300 tiles is about 2 MB at the median tile.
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
