// The cache trend of the last N hours holds only requests of those N hours. Usage rows carry an
// ISO time ("2026-12-05T00:30:00.000Z"); a request from earlier on the day the window starts is
// outside it. In-process, no server:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-cache-trend.mts
import { getDbInstance } from "../../src/lib/db/core.ts";
import { getCacheTrend } from "../../src/lib/db/settings/cacheMetrics.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const hours = 2;
const now = Date.now();
const windowStart = new Date(now - hours * 60 * 60 * 1000);
// Midnight of the day the window starts: always before the window start (unless it is midnight).
const sameDayEarlier = `${windowStart.toISOString().slice(0, 10)}T00:00:00.000Z`;
const inside = new Date(now - 30 * 60 * 1000).toISOString();

const db = getDbInstance();
const add = db.prepare(
  `INSERT INTO usage_history (provider, model, tokens_input, tokens_cache_read, timestamp) VALUES (?, ?, ?, ?, ?)`
);
add.run("alpha", "model-a", 100, 50, sameDayEarlier);
add.run("alpha", "model-a", 100, 50, inside);

const trend = await getCacheTrend(hours);
const requests = trend.reduce((sum, point) => sum + point.requests, 0);
check("a request inside the window is counted", trend.some((p) => p.timestamp === `${inside.slice(0, 13)}:00:00Z`), JSON.stringify(trend));
// The two rows always fall in different hours: the earlier one is more than 90 minutes older.
check("a request earlier on the first day is not", requests === 1, JSON.stringify(trend));
check("the cached tokens are those of the one request", trend.reduce((s, p) => s + p.cachedTokens, 0) === 50);

process.exit(failed ? 1 : 0);
