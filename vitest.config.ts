import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "scripts/zhihu-controlled-sync.test.mjs", "scripts/zhihu-article-properties.test.mjs"],
    environment: "node",
    coverage: {
      provider: "v8",
      include: [
        "src/core/**/*.ts",
        "src/sources/github/verify.ts",
        "src/sources/github/trim.ts",
        "src/sources/gmail/extract.ts",
        "src/sources/slack/normalize.ts",
        "src/db/**/*.ts",
      ],
      exclude: ["src/**/*.test.ts"],
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 75,
        statements: 80,
      },
    },
  },
});
