/** Filename pattern for migration modules (must match migration `id`). */
export const MIGRATION_FILENAME_PATTERN =
  /^\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*\.ts$/;

export const MIGRATION_ID_PATTERN =
  /^\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Default local/CI directory for migration dry-run and apply artifacts. */
export const DEFAULT_MIGRATION_ARTIFACTS_DIR = "migration-artifacts";

/** Attempts to persist `status: done` after a successful apply. */
export const MARK_DONE_MAX_ATTEMPTS = 3;

/** Base backoff between mark-done retries (attempt n waits n * this many ms). */
export const MARK_DONE_RETRY_BASE_MS = 200;
