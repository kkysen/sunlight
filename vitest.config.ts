import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The real-data tests take a few seconds alone, and more than the default 5 s when the machine is busy.
    testTimeout: 60_000,
    // Keep agents' worktree copies under `.claude/worktrees/` out of the run.
    include: ["src/**/*.test.ts"],
  },
});
