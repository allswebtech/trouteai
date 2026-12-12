-- Migration: quota_member_breakdown
-- Version:   20261121024244 (UTC YYYYMMDDHHMMSS; creation order, not merge order)
-- Opt-in member usage bars for the self-service quota page. Off for every pool.
ALTER TABLE quota_pools ADD COLUMN member_breakdown INTEGER NOT NULL DEFAULT 0;
