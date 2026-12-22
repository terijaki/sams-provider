import { defineConfig } from "vitest/config";

/** Vitest config for @tanstack/oracles only. Kept apart from unit tests. */
export default defineConfig({
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    root: ".",
    include: ["**/*oracle*.test.ts"],
    environment: "node",
  },
});
