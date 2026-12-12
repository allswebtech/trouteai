-- Migration: call_log_context_token_counts
-- Version:   20261130005449 (UTC YYYYMMDDHHMMSS; creation order, not merge order)
-- Estimated token counts by input category. NULL for earlier or unmeasured calls.
-- ensureCallLogsColumns() back-fills the same column (the call-log INSERT names it).
ALTER TABLE call_logs ADD COLUMN context_token_counts TEXT;
