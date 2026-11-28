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
        // Precache the app shell only. Map tiles and styles are never cached.
        globPatterns: ["**/*.{js,css,html,svg,png,ico,webmanifest}"],
        maximumFileSizeToCacheInBytes: 3 * 1024 * 1024,
        navigateFallback: "index.html",
        runtimeCaching: [],
      },
    }),
  ],
});
