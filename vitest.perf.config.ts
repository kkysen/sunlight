import { defineConfig } from "vitest/config";

// Timing runs only: `bun run perf`. The default `bun run test` does not include these.
export default defineConfig({
  test: {
    include: ["src/**/*.perf.ts"],
    // Show the logged timings even though the test passes.
    silent: false,
  },
});
