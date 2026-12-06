// compression_cache_stats rows get SQLite's own CURRENT_TIMESTAMP text ("YYYY-MM-DD HH:MM:SS").
// The retention clean-up removes rows older than the retention and keeps a row of the cut-off
// day that is still younger than it. An ISO cut-off ("YYYY-MM-DDTHH:MM:SS.sssZ") compared as text
// sorts every row of that day before it, so such a row went up to a day early.
// In-process, made-up data only.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-cache-stats-retention.mts
import { getDbInstance } from "../../src/lib/db/core.ts";
import { recordCacheStats } from "../../src/lib/db/compressionCacheStats.ts";
import { cleanupCompressionCacheStats } from "../../src/lib/db/cleanup.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const DAY_MS = 86_400_000;
const RETENTION_DAYS = 30; // the default of retention.compressionCacheStats
const db = getDbInstance();
const sqliteText = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

const add = (provider: string) =>
  recordCacheStats({
    provider,
    model: "example-model",
    compressionMode: "standard",
    cacheControlPresent: false,
    estimatedCacheHit: false,
    tokensSavedCompression: 10,
    tokensSavedCaching: 0,
    netSavings: 10,
  });
add("old");
add("edge");
add("new");

const stored = db
  .prepare("SELECT created_at FROM compression_cache_stats WHERE provider = 'new'")
  .get() as { created_at: string };
check(
  "a recorded row carries SQLite's own timestamp text",
  /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(stored.created_at),
  stored.created_at
);

const cutoffMs = Date.now() - RETENTION_DAYS * DAY_MS;
const setAt = (provider: string, ms: number) =>
  db
    .prepare("UPDATE compression_cache_stats SET created_at = ? WHERE provider = ?")
    .run(sqliteText(ms), provider);
setAt("old", cutoffMs - DAY_MS); // 31 days old
setAt("edge", cutoffMs + 60_000); // the cut-off day, one minute younger than the retention

const result = await cleanupCompressionCacheStats();
const left = (
  db.prepare("SELECT provider FROM compression_cache_stats ORDER BY provider").all() as Array<{
    provider: string;
  }>
).map((r) => r.provider);

check("a 31-day-old row is removed", !left.includes("old"), `left: ${left.join(",")}`);
check(
  "a row one minute younger than the retention is kept",
  left.includes("edge"),
  `left: ${left.join(",")}`
);
check("a row of today is kept", left.includes("new"), `left: ${left.join(",")}`);
check("the result counts one removed row", result.deleted === 1, `deleted ${result.deleted}`);
check("no error", result.errors === 0, `errors ${result.errors}`);

process.exit(failed ? 1 : 0);
