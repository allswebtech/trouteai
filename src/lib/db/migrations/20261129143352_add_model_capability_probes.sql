-- Migration: add_model_capability_probes
-- Version:   20261129143352 (UTC YYYYMMDDHHMMSS; creation order, not merge order)
CREATE TABLE IF NOT EXISTS model_capability_probes (
  connection_id TEXT NOT NULL REFERENCES provider_connections(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  capability TEXT NOT NULL,
  verdict TEXT NOT NULL,
  probed_at INTEGER NOT NULL,
  PRIMARY KEY (connection_id, model, capability)
);

CREATE INDEX IF NOT EXISTS idx_model_capability_probes_probed_at
  ON model_capability_probes (probed_at);
