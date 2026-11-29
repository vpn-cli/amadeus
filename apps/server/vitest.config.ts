import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      provider: "v8",
      include: ["src/session/**/*.ts"],
      exclude: ["src/session/**/*.test.ts", "src/session/__test__/**"],
    },
  },
});
