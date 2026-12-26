import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      provider: "v8",
      // The 4 default reporters and json-summary. scripts/coverage-summary.ts reads
      // coverage/coverage-summary.json and writes the coverage table of the CI job summary.
      reporter: ["text", "html", "clover", "json", "json-summary"],
      // Each folder of src that holds code. src/container holds test files only.
      include: [
        "src/session/**/*.ts",
        "src/runtime/**/*.ts",
        "src/db/**/*.ts",
        "src/adapters/**/*.ts",
        "src/lifecycle/**/*.ts",
        "src/*.ts",
        "src/abuse/**/*.ts",
        "src/agent/**/*.ts",
        "src/assets/**/*.ts",
        "src/echo/**/*.ts",
        "src/metrics/**/*.ts",
        "src/pipeline/**/*.ts",
        "src/record/**/*.ts",
        "src/static/**/*.ts",
        "src/summary/**/*.ts",
        "src/tools/**/*.ts",
        "src/usage/**/*.ts",
        "src/vad/**/*.ts",
        "src/ws/**/*.ts",
      ],
      exclude: [
        "src/**/*.test.ts",
        "src/session/__test__/**",
        "src/session/types.ts",
      ],
      thresholds: {
        "src/session/**/*.ts": {
          statements: 95,
          branches: 90,
          functions: 95,
          lines: 95,
        },
        "src/runtime/**/*.ts": {
          statements: 90,
          branches: 85,
          functions: 90,
          lines: 90,
        },
        "src/runtime/executors/**/*.ts": {
          statements: 90,
          branches: 85,
          functions: 90,
          lines: 90,
        },
        "src/db/**/*.ts": {
          statements: 85,
          branches: 80,
          functions: 85,
          lines: 85,
        },
        // Adapter thresholds: measured value (2026-12-18), rounded down, minus 1 point.
        "src/adapters/*.ts": {
          statements: 96,
          branches: 91,
          functions: 80,
          lines: 96,
        },
        "src/adapters/llm/**/*.ts": {
          statements: 84,
          branches: 81,
          functions: 99,
          lines: 84,
        },
        "src/adapters/stt/**/*.ts": {
          statements: 83,
          branches: 67,
          functions: 99,
          lines: 83,
        },
        "src/adapters/tts/**/*.ts": {
          statements: 71,
          branches: 62,
          functions: 89,
          lines: 71,
        },
        "src/adapters/vad/**/*.ts": {
          statements: 88,
          branches: 82,
          functions: 99,
          lines: 88,
        },
        "src/adapters/clips/**/*.ts": {
          statements: 99,
          branches: 99,
          functions: 99,
          lines: 99,
        },
        "src/adapters/fakes/**/*.ts": {
          statements: 86,
          branches: 78,
          functions: 91,
          lines: 86,
        },
        // Lifecycle thresholds: measured value (2026-12-22), rounded down, minus 1 point.
        "src/lifecycle/**/*.ts": {
          statements: 96,
          branches: 94,
          functions: 99,
          lines: 96,
        },
      },
    },
  },
});
