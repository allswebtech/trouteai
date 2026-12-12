-- Migration: webhook_delivery_queue
-- Version:   20261129143055 (UTC YYYYMMDDHHMMSS; creation order, not merge order)
CREATE TABLE IF NOT EXISTS webhook_delivery_queue (
  id TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  destination_fingerprint TEXT NOT NULL,
  payload TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_webhook_delivery_queue_due
  ON webhook_delivery_queue(available_at, id);
CREATE INDEX IF NOT EXISTS idx_webhook_delivery_queue_webhook
  ON webhook_delivery_queue(webhook_id);
