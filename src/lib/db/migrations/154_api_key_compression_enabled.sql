-- Per-API-key prompt compression policy.
-- Existing and newly-created keys preserve the historical enabled behavior.
ALTER TABLE api_keys ADD COLUMN compression_enabled INTEGER NOT NULL DEFAULT 1;
