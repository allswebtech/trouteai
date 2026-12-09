-- What the request that wrote a semantic cache entry cost in USD, so a later hit reports the
-- real saving. Older entries keep NULL and the hit falls back to pricing the stored usage.
ALTER TABLE semantic_cache ADD COLUMN original_cost_usd REAL DEFAULT NULL;
