import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    root: ".",
    include: ["**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/cdk.out/**", "**/*oracle*.test.ts"],
    environment: "node",
    reporters:
      process.env.GITHUB_ACTIONS === "true"
        ? ["default", "github-actions"]
        : ["default"],
    env: {
      JSII_DEPRECATED: "quiet",
      VARLOCK_ENV: "test",
      CDK_ENVIRONMENT: "dev",
      SAMS_TABLE_NAME: "test-sams-table",
      SAMS_API_KEY: "test-sams-api-key",
      SSM_PREFIX: "/sams-provider/dev",
      EVENT_BUS_NAME: "sams-provider",
      LOGO_BUCKET_NAME: "test-logo-bucket",
      LOGO_PUBLIC_BASE_URL: "https://cdn.example",
    },
  },
});
