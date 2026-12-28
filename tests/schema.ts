// Reconstruct earlier versions from a fresh, isolated test database.
export const v5 = `
  DROP TABLE run_reviews;
  DROP INDEX failed_runs;
`
export const v4 =
  v5 +
  `
  DROP INDEX pending_retry;
  DROP INDEX retry_source;
  ALTER TABLE runs DROP COLUMN retryOf;
  ALTER TABLE runs DROP COLUMN retryAttempt;
  ALTER TABLE runs DROP COLUMN retryAt;
  PRAGMA user_version=4;
`
export const v3 = v4 + 'ALTER TABLE runtime DROP COLUMN timeZone; PRAGMA user_version=3;'
export const v2 = v3 + 'ALTER TABLE tasks DROP COLUMN emptyVariableNames; PRAGMA user_version=2;'
export const v1 = v2 + 'ALTER TABLE tasks DROP COLUMN plan; PRAGMA user_version=1;'
