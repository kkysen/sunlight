import { defineConfig } from "vite";

export default defineConfig({
  base: "/sunlight/",
  build: {
    // MapLibre GL JS alone is about 1 MB minified.
    chunkSizeWarningLimit: 1500,
  },
});
