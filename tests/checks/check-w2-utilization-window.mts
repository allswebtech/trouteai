// Each point of the utilization chart names its quota window (the page shows it under the time).
// Points are grouped per window, so two windows of one provider give two named points.
// In-process, no server:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-utilization-window.mts
import { getAggregatedSnapshots, saveQuotaSnapshot } from "../../src/lib/db/quotaSnapshots.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const base = {
  provider: "alpha",
  connection_id: "conn-1",
  is_exhausted: 0,
  next_reset_at: null,
  window_duration_ms: null,
  raw_data: null,
};
saveQuotaSnapshot({ ...base, window_key: "weekly", remaining_percentage: 40 } as never);
saveQuotaSnapshot({ ...base, window_key: "session", remaining_percentage: 90 } as never);

const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
const byProvider = getAggregatedSnapshots({ since, bucketMinutes: 60 });
const keys = byProvider.map((p) => p.windowKey).sort();
check("two windows give two points", byProvider.length === 2, JSON.stringify(byProvider));
check("each point names its window", keys[0] === "session" && keys[1] === "weekly", JSON.stringify(keys));
const weekly = byProvider.find((p) => p.windowKey === "weekly");
check("and keeps its own remaining share", weekly?.remainingPct === 40);

const byConnection = getAggregatedSnapshots({ since, bucketMinutes: 60, aggregateBy: "connection" });
check(
  "per account too",
  byConnection.length === 2 && byConnection.every((p) => typeof p.windowKey === "string" && p.windowKey),
  JSON.stringify(byConnection)
);
check("an account point is named provider:account", byConnection[0]?.provider === "alpha:conn-1");

process.exit(failed ? 1 : 0);
