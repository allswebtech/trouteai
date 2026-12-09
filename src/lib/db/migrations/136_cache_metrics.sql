-- The semantic cache's hit, miss and tokens-saved counters. Until now the table was made only
-- when the cache first ran, so a fresh install and an upgraded one had different tables.
CREATE TABLE IF NOT EXISTS cache_metrics (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT OR IGNORE INTO cache_metrics (key, value) VALUES ('hits', 0), ('misses', 0), ('tokens_saved', 0);
