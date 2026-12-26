import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      provider: "v8",
      // json-summary: apps/server/scripts/coverage-summary.ts reads coverage/coverage-summary.json.
      reporter: ["text", "json-summary"],
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts"],
      // Thresholds: measured value (2026-12-26), rounded down, minus 1 point.
      thresholds: {
        statements: 79,
        branches: 73,
        functions: 85,
        lines: 79,
      },
    },
  },
});
