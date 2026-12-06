// Requests per provider per date count the requests of a day, also for days older than the raw
// window, where one summary row holds a whole day of one model. In-process, no server:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-provider-daily.mts
import { getDbInstance } from "../../src/lib/db/core.ts";
import { buildUnifiedSource, getProviderDailyUsageRows } from "../../src/lib/db/usageAnalytics.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const db = getDbInstance();
const addSummary = db.prepare(
  `INSERT INTO daily_usage_summary (provider, model, date, total_requests, total_input_tokens, total_output_tokens)
   VALUES (?, ?, ?, ?, ?, ?)`
);
addSummary.run("alpha", "model-a", "2026-01-10", 40, 400, 40);
addSummary.run("alpha", "model-b", "2026-01-10", 2, 20, 2);
const addRaw = db.prepare(
  `INSERT INTO usage_history (provider, model, tokens_input, tokens_output, timestamp) VALUES (?, ?, ?, ?, ?)`
);
addRaw.run("alpha", "model-a", 10, 1, "2026-03-01T10:00:00.000Z");
addRaw.run("alpha", "model-a", 10, 1, "2026-03-01T11:00:00.000Z");
addRaw.run("alpha", "model-b", 10, 1, "2026-03-01T12:00:00.000Z");

const { unifiedSource, unifiedParams } = buildUnifiedSource({
  sinceIso: null,
  untilIso: null,
  rawCutoffDate: "2026-02-01",
  apiKeyWhere: "",
  apiKeyParams: {},
});
const rows = getProviderDailyUsageRows(unifiedSource, unifiedParams);
const day = (date: string) => rows.find((r) => r.date === date && r.provider === "alpha");

check("a summarised day counts its 42 requests", day("2026-01-10")?.requests === 42, JSON.stringify(day("2026-01-10")));
check("and its tokens", day("2026-01-10")?.totalTokens === 462);
check("a raw day counts its 3 requests", day("2026-03-01")?.requests === 3, JSON.stringify(day("2026-03-01")));
check("newest date first", rows[0]?.date === "2026-03-01");

process.exit(failed ? 1 : 0);
