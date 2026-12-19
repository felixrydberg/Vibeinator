import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "apps/{commander,chat,shell}/**/*.test.ts",
      "packages/*/src/**/*.test.ts",
      "scripts/*.test.ts",
    ],
    testTimeout: 25000,
  },
});
