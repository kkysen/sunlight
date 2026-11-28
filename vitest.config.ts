import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Keep agents' worktree copies under `.claude/worktrees/` out of the run.
    include: ["src/**/*.test.ts"],
  },
});
