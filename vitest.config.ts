import { defineConfig } from "vitest/config";
import { configDefaults } from "vitest/config";

// Opt-in live suites: slow / networked / load tests that should not run in the
// default `npm test` pass. Set RUN_LIVE=1 to include them.
const liveSuites = [
  "test/e2e/**",
  "test/perf/**",
  "test/fuzz.test.ts",
  "test/live-concurrency.test.ts",
];

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // Preserve vitest's default excludes (node_modules, dist, etc) and add the
    // live suites unless they are explicitly opted in via RUN_LIVE=1.
    exclude: [
      ...configDefaults.exclude,
      ...(process.env.RUN_LIVE === "1" ? [] : liveSuites),
    ],
  },
});
