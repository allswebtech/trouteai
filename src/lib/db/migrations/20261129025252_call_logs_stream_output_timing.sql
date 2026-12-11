-- Migration: call_logs_stream_output_timing
-- Version:   20261129025252 (UTC YYYYMMDDHHMMSS; creation order, not merge order)
-- NULL on historical and non-streaming rows. Zero records a stream with no measurable interval.
ALTER TABLE call_logs ADD COLUMN generation_ms INTEGER DEFAULT NULL;
ALTER TABLE call_logs ADD COLUMN max_output_gap_ms INTEGER DEFAULT NULL;
