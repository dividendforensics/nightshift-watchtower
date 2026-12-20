import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 60000,
    env: {
      NIGHTSHIFT_OFFLINE: "1"
    },
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      reportsDirectory: "coverage",
      include: ["src/**/*.ts"],
      exclude: ["src/types.ts", "src/cli.ts"],
      thresholds: {
        lines: 80
      }
    }
  }
});
