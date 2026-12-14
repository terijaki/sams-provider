import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["**/*oracle*.test.ts"],
    environment: "node",
  },
  resolve: {
    alias: {
      "@": new URL("./", import.meta.url).pathname,
      "@lib": new URL("./lib", import.meta.url).pathname,
      "@src": new URL("./src", import.meta.url).pathname,
      "@utils": new URL("./utils", import.meta.url).pathname,
      "@lambda": new URL("./lambda", import.meta.url).pathname,
      "@project.config": new URL("./project.config.ts", import.meta.url).pathname,
      "sams-provider-events": new URL(
        "./packages/sams-provider-events/src/index.ts",
        import.meta.url,
      ).pathname,
    },
  },
});
