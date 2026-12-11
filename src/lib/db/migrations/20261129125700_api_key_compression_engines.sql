-- Migration: api_key_compression_engines
-- Version:   20261129125700 (UTC YYYYMMDDHHMMSS; creation order, not merge order)
-- NULL inherits the routing and global defaults. A JSON array selects engines explicitly.
ALTER TABLE api_keys ADD COLUMN compression_engines TEXT;
