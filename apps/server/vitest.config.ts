import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      provider: "v8",
      include: [
        "src/session/**/*.ts",
        "src/runtime/**/*.ts",
        "src/db/**/*.ts",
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
      },
    },
  },
});
