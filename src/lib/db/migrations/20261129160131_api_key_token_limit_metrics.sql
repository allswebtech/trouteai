-- Migration: api_key_token_limit_metrics
-- Version:   20261129160131 (UTC YYYYMMDDHHMMSS; creation order, not merge order)
-- Backfill legacy rows. On replay, the migration runner skips the existing
-- column and the rebuild below preserves its classifications.
ALTER TABLE api_key_token_limits ADD COLUMN metric TEXT NOT NULL DEFAULT 'total';

-- Extend the unique scope/window slot with a token metric. Snapshot the child
-- rows before the rebuild because dropping the parent can cascade.
CREATE TEMP TABLE token_metric_counters AS SELECT * FROM api_key_token_counters;
CREATE TEMP TABLE token_metric_resets AS SELECT * FROM api_key_token_limit_reset_logs;

CREATE TABLE api_key_token_limits_by_metric (
  id              TEXT PRIMARY KEY,
  api_key_id      TEXT NOT NULL,
  scope_type      TEXT NOT NULL CHECK (scope_type IN ('model', 'provider', 'global')),
  scope_value     TEXT NOT NULL DEFAULT '',
  metric          TEXT NOT NULL DEFAULT 'total' CHECK (metric IN ('total', 'input', 'output')),
  token_limit     INTEGER NOT NULL CHECK (token_limit >= 0 AND (metric != 'total' OR token_limit > 0)),
  reset_interval  TEXT NOT NULL DEFAULT 'monthly' CHECK (reset_interval IN ('daily', 'weekly', 'monthly')),
  reset_time      TEXT,
  enabled         INTEGER NOT NULL DEFAULT 1,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (api_key_id, scope_type, scope_value, reset_interval, metric)
);

INSERT INTO api_key_token_limits_by_metric
  (id, api_key_id, scope_type, scope_value, metric, token_limit, reset_interval, reset_time,
   enabled, created_at, updated_at)
SELECT id, api_key_id, scope_type, scope_value, metric, token_limit, reset_interval, reset_time,
       enabled, created_at, updated_at
FROM api_key_token_limits;

DROP TABLE api_key_token_limits;
ALTER TABLE api_key_token_limits_by_metric RENAME TO api_key_token_limits;
CREATE INDEX idx_aktl_api_key_id ON api_key_token_limits (api_key_id);

INSERT OR IGNORE INTO api_key_token_counters (limit_id, window_start, tokens_used, updated_at)
SELECT limit_id, window_start, tokens_used, updated_at FROM token_metric_counters;

INSERT OR IGNORE INTO api_key_token_limit_reset_logs (id, limit_id, reset_at, prev_tokens, window_start)
SELECT id, limit_id, reset_at, prev_tokens, window_start FROM token_metric_resets;

DROP TABLE token_metric_counters;
DROP TABLE token_metric_resets;
