Lambda handlers are thin: load SSM config, construct clients, call `src/` services, record sync metadata on failure.

Export handlers through `wrapLambdaHandler` in `lambda/utils/sentry.ts` (Sentry error capture; no-op when `SENTRY_DSN` is unset). Use `createLambdaLogger` from `lambda/utils/logger.ts` for structured CloudWatch logs. Log lines are JSON with `timestamp` (ISO-8601), `level`, `service`, and `message` plus optional context keys. They no longer include Powertools fields such as `cold_start` or `function_request_id`; update CloudWatch Logs Insights queries that relied on those names.

Keep SAMS workarounds (null logos, associations omitted from paginated lists) in `src/`, not duplicated in handlers.
