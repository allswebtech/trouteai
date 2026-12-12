-- Migration: passkeys
-- Version:   20261130091000 (UTC YYYYMMDDHHMMSS; creation order, not merge order)
-- Credential material lives only in this table. It is not a settings key, so
-- GET /api/settings and settings export/backup cannot return it.

CREATE TABLE IF NOT EXISTS passkeys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  public_key TEXT NOT NULL,
  counter INTEGER NOT NULL DEFAULT 0,
  transports TEXT NOT NULL DEFAULT '[]',
  rp_id TEXT NOT NULL,
  device_type TEXT NOT NULL,
  backed_up INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_passkeys_rp_id ON passkeys (rp_id);
