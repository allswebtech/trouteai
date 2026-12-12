// A stacked compression run writes one row per engine into compression_engine_breakdown beside
// its compression_analytics row. The retention clean-up and the usage reset remove those
// per-engine rows together with their runs, so the per-engine numbers do not outlive the runs.
// In-process, made-up data only.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-breakdown-cleanup.mts
import { getDbInstance } from "../../src/lib/db/core.ts";
import {
  getPerEngineAnalytics,
  insertCompressionAnalyticsRow,
  insertCompressionEngineBreakdown,
} from "../../src/lib/db/compressionAnalytics.ts";
import {
  cleanupCompressionAnalytics,
  cleanupCompressionEngineBreakdown,
  resetUsageHistory,
} from "../../src/lib/db/cleanup.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const DAY_MS = 86_400_000;
const db = getDbInstance();
const iso = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY_MS).toISOString();

function stackedRun(requestId: string, daysAgo: number) {
  const timestamp = iso(daysAgo);
  insertCompressionAnalyticsRow({
    timestamp,
    mode: "stacked",
    engine: "stacked",
    provider: "shop",
    original_tokens: 100,
    compressed_tokens: 60,
    tokens_saved: 40,
    request_id: requestId,
  });
  insertCompressionEngineBreakdown([
    { timestamp, request_id: requestId, engine: "rtk", original_tokens: 100, compressed_tokens: 80, tokens_saved: 20 },
    { timestamp, request_id: requestId, engine: "caveman", original_tokens: 80, compressed_tokens: 60, tokens_saved: 20 },
  ]);
}

const breakdownIds = () =>
  (
    db
      .prepare("SELECT DISTINCT request_id FROM compression_engine_breakdown ORDER BY request_id")
      .all() as Array<{ request_id: string }>
  ).map((r) => r.request_id);

// 1. Retention (30 days by default): a 60-day-old run and its engine rows go, today's stay.
stackedRun("req-old", 60);
stackedRun("req-new", 0);
// The scheduled pass (runAutoCleanup) runs both with the same retention window.
const retention = await cleanupCompressionAnalytics();
const breakdownRetention = await cleanupCompressionEngineBreakdown();
check(
  "the retention clean-up reports no error",
  retention.errors === 0 && breakdownRetention.errors === 0,
  `errors ${retention.errors}/${breakdownRetention.errors}`
);
check(
  "the retention clean-up removes the engine rows of a 60-day-old run",
  !breakdownIds().includes("req-old"),
  `left: ${breakdownIds().join(",")}`
);
check("the engine rows of today's run are kept", breakdownIds().includes("req-new"));
const rtkAfterRetention = getPerEngineAnalytics("rtk", 365);
check("per-engine runs count only the kept run", rtkAfterRetention.runs === 1, `runs ${rtkAfterRetention.runs}`);

// 2. A reset of the last day keeps today's run and removes a two-day-old one.
stackedRun("req-two-days", 2);
const dayReset = await resetUsageHistory("1d");
check("a one-day reset reports no error", dayReset.errors === 0, `errors ${dayReset.errors}`);
check(
  "a one-day reset removes the engine rows of a two-day-old run",
  !breakdownIds().includes("req-two-days"),
  `left: ${breakdownIds().join(",")}`
);
check("a one-day reset keeps the engine rows of today's run", breakdownIds().includes("req-new"));

// 3. A reset of everything leaves no per-engine numbers.
const allReset = await resetUsageHistory("all");
check("a full reset reports no error", allReset.errors === 0, `errors ${allReset.errors}`);
const rtkAfterReset = getPerEngineAnalytics("rtk", 365);
check("after a full reset no engine rows are left", breakdownIds().length === 0, `left: ${breakdownIds().join(",")}`);
check("after a full reset per-engine runs are 0", rtkAfterReset.runs === 0, `runs ${rtkAfterReset.runs}`);
check(
  "the full reset still counts the compression run rows it removed",
  allReset.deletedCompressionAnalytics === 1,
  `deletedCompressionAnalytics ${allReset.deletedCompressionAnalytics}`
);

process.exit(failed ? 1 : 0);
