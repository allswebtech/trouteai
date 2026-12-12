-- Migration: call_logs_quota_metadata
-- Version:   20261130222148 (UTC YYYYMMDDHHMMSS; creation order, not merge order)
-- structured quota metadata from a rate-limited attempt. Gemini free-tier 429
-- bodies carry `error.details[].QuotaFailure.violations[].quotaId` (per-minute vs per-day),
-- `RetryInfo.retryDelay` and a reset ETA; TRouteAI already parsed them to drive cooldowns
-- but only the resulting counter lived on. These columns make the parse auditable after the
-- fact without overloading `resilience_actions` (compact counters, closed key set).
--
-- All four are NULL for rows written before this migration, for attempts that were not
-- rate-limited, and for 429 bodies without a QuotaFailure detail. `retry_delay_ms` is a
-- duration in milliseconds, and `reset_at` is a Unix timestamp in milliseconds.
-- The runner checks the four columns before recording an already complete schema and
-- skips existing columns when completing a partial schema.

ALTER TABLE call_logs ADD COLUMN quota_id TEXT DEFAULT NULL;
ALTER TABLE call_logs ADD COLUMN quota_window TEXT DEFAULT NULL;
ALTER TABLE call_logs ADD COLUMN retry_delay_ms INTEGER DEFAULT NULL;
ALTER TABLE call_logs ADD COLUMN reset_at INTEGER DEFAULT NULL;
