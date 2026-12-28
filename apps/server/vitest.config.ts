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
        "src/retention/**/*.ts",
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
        "src/vad/__test__/**",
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
        // Embeddings thresholds: measured value (2026-12-26), rounded down, minus 1 point.
        "src/adapters/embeddings/**/*.ts": {
          statements: 94,
          branches: 82,
          functions: 96,
          lines: 94,
        },
        // Lifecycle thresholds: measured value (2026-12-22), rounded down, minus 1 point.
        "src/lifecycle/**/*.ts": {
          statements: 96,
          branches: 94,
          functions: 99,
          lines: 96,
        },
        // Thresholds of the other folders (2026-12-26): the lower value of a local run (Windows) and
        // the CI run 51893312744 (Linux), rounded down, minus 1 point.
        "src/*.ts": {
          statements: 89,
          branches: 91,
          functions: 92,
          lines: 89,
        },
        "src/abuse/**/*.ts": {
          statements: 99,
          branches: 98,
          functions: 99,
          lines: 99,
        },
        "src/adapters/turn-detector/**/*.ts": {
          statements: 99,
          branches: 92,
          functions: 99,
          lines: 99,
        },
        "src/agent/**/*.ts": {
          statements: 88,
          branches: 82,
          functions: 86,
          lines: 88,
        },
        "src/assets/**/*.ts": {
          statements: 90,
          branches: 89,
          functions: 99,
          lines: 90,
        },
        "src/echo/**/*.ts": {
          statements: 46,
          branches: 88,
          functions: 82,
          lines: 46,
        },
        "src/metrics/**/*.ts": {
          statements: 97,
          branches: 90,
          functions: 96,
          lines: 97,
        },
        "src/pipeline/**/*.ts": {
          statements: 96,
          branches: 87,
          functions: 99,
          lines: 96,
        },
        "src/record/**/*.ts": {
          statements: 92,
          branches: 90,
          functions: 99,
          lines: 92,
        },
        // Retention thresholds: fixed values of the plan (run 20261228-0202-retain).
        "src/retention/**/*.ts": {
          statements: 90,
          branches: 85,
          functions: 90,
          lines: 90,
        },
        "src/static/**/*.ts": {
          statements: 97,
          branches: 92,
          functions: 99,
          lines: 97,
        },
        "src/summary/**/*.ts": {
          statements: 96,
          branches: 94,
          functions: 92,
          lines: 96,
        },
        "src/tools/**/*.ts": {
          statements: 98,
          branches: 95,
          functions: 99,
          lines: 98,
        },
        "src/usage/**/*.ts": {
          statements: 97,
          branches: 95,
          functions: 99,
          lines: 97,
        },
        "src/vad/**/*.ts": {
          statements: 96,
          branches: 98,
          functions: 99,
          lines: 96,
        },
        "src/ws/**/*.ts": {
          statements: 89,
          branches: 72,
          functions: 99,
          lines: 89,
        },
      },
    },
  },
});
