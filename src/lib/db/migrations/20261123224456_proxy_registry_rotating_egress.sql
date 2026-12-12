-- Migration: proxy_registry_rotating_egress
-- Version:   20261123224456 (UTC YYYYMMDDHHMMSS; creation order, not merge order)
-- Per-proxy mark for a rotating endpoint (a gateway that hands out a new exit address per
-- connection). A marked member is never set aside for a per-IP quota refusal and never
-- counts as sharing an observed exit address with a neighbor. 0 keeps today's behavior.
ALTER TABLE proxy_registry ADD COLUMN rotating_egress INTEGER NOT NULL DEFAULT 0;
