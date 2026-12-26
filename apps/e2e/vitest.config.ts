import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Files build the same extension, each for its own backend, and Vite allows one build of a
    // project at a time.
    fileParallelism: false,
  },
});
