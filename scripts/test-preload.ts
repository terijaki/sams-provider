/**
 * Env defaults previously set in vitest.config.ts `test.env`.
 * Loaded via bunfig.toml `[test].preload` for every `bun test` run.
 */
process.env.JSII_DEPRECATED ??= "quiet";
process.env.VARLOCK_ENV ??= "test";
process.env.CDK_ENVIRONMENT ??= "dev";
process.env.SAMS_TABLE_NAME ??= "test-sams-table";
process.env.SAMS_API_KEY ??= "test-sams-api-key";
process.env.SSM_PREFIX ??= "/sams-provider/dev";
process.env.EVENT_BUS_NAME ??= "sams-provider";
process.env.LOGO_BUCKET_NAME ??= "test-logo-bucket";
process.env.LOGO_PUBLIC_BASE_URL ??= "https://cdn.example";
