import { defineConfig } from "vite-plus";

/** Vitest config for @tanstack/oracles only. Kept apart from `vp test`. */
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
