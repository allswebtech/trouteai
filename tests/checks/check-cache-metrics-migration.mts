// The semantic cache's counters table comes from a migration: a fresh database has
// `cache_metrics` with its three rows before the cache ever runs, the same as an upgraded one.
// Running the migration's statements again changes nothing (an upgrade over a lazily made table).
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-metrics-migration.mts
process.on("warning", () => {});
import fs from "node:fs";

const { getDbInstance } = await import("../../src/lib/db/core.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const db = getDbInstance();
const table = db
  .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cache_metrics'")
  .get();
check("fresh database has cache_metrics before the cache runs", !!table);
const rows = db.prepare("SELECT key, value FROM cache_metrics ORDER BY key").all() as Array<{
  key: string;
  value: number;
}>;
check(
  "the three counters start at 0",
  JSON.stringify(rows) ===
    JSON.stringify([
      { key: "hits", value: 0 },
      { key: "misses", value: 0 },
      { key: "tokens_saved", value: 0 },
    ]),
  JSON.stringify(rows)
);

db.prepare("UPDATE cache_metrics SET value = 7 WHERE key = 'hits'").run();
const sql = fs.readFileSync(
  new URL("../../src/lib/db/migrations/136_cache_metrics.sql", import.meta.url),
  "utf8"
);
db.exec(sql);
const hits = db.prepare("SELECT value FROM cache_metrics WHERE key = 'hits'").get() as {
  value: number;
};
check("running it again keeps the counters", hits?.value === 7, JSON.stringify(hits));

// The lazy create in the cache stays harmless on top of the migration.
const { getCacheStats } = await import("../../src/lib/semanticCache.ts");
check("the cache reads the migrated counters", getCacheStats().hits === 7);

console.log(failed === 0 ? "PASS  check-cache-metrics-migration" : `FAIL  ${failed} case(s)`);
process.exit(failed === 0 ? 0 : 1);
