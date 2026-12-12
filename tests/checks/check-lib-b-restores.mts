// Fixes of ours in src/lib that the update to the new upstream code had dropped, and the rules of
// the new background jobs:
// - call logs keep the fallback that answered (call_logs.fallback, fallback_attempts);
// - the call-log artifacts stay inside CALL_LOG_MAX_TOTAL_MB as well as the count cap, newest kept;
// - a WebSocket handshake needs a key or a session while REQUIRE_API_KEY is on, also with the
//   wsAuth setting off;
// - the webhook delivery worker stops polling once its queue is empty;
// - the request log totals read no column of the removed marketplace (buyer_cost_micro), so they
//   keep working once that column's healer is gone.
// Offline, in the check's own data folder (run.sh). Run from the repository root:
//   sh tests/checks/run.sh check-lib-b-restores.mts
import fs from "node:fs";
import path from "node:path";

process.env.TROUTEAI_DISABLE_BACKGROUND_SERVICES = "1";
// A presented key is looked up by its keyed hash, which needs the install key the server's start
// makes from API_KEY_SECRET; this check calls the handshake directly, without that start.
process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "debug"] as const) console[k] = () => {};

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const { getDbInstance } = await import("../../src/lib/db/core.ts");
const db = getDbInstance();

// 1. The fallback of a call log survives the write and the read.
const { saveCallLog, getCallLogById, waitForCallLogSaves } = await import(
  "../../src/lib/usage/callLogs.ts"
);
await saveCallLog(
  {
    id: "made-up-fallback",
    status: 200,
    model: "made-up-model",
    provider: "openai",
    fallback: "  made-up-second-account  ",
    fallbackAttempts: 2.4,
  },
  true
);
await saveCallLog(
  { id: "made-up-no-fallback", status: 200, model: "made-up-model", provider: "openai" },
  true
);
await saveCallLog(
  {
    id: "made-up-long-fallback",
    status: 200,
    model: "made-up-model",
    provider: "openai",
    fallback: "x".repeat(500),
    fallbackAttempts: -3,
  },
  true
);
await waitForCallLogSaves(5_000);
const withFallback = (await getCallLogById("made-up-fallback")) as Record<string, unknown> | null;
check(
  "a call log keeps its fallback, trimmed, and the attempts as a whole number",
  withFallback?.fallback === "made-up-second-account" && withFallback?.fallbackAttempts === 2,
  JSON.stringify({ fallback: withFallback?.fallback, attempts: withFallback?.fallbackAttempts })
);
const without = (await getCallLogById("made-up-no-fallback")) as Record<string, unknown> | null;
check(
  "a call log without a fallback has none and 0 attempts",
  without !== null && without.fallback === null && without.fallbackAttempts === 0,
  JSON.stringify({ fallback: without?.fallback, attempts: without?.fallbackAttempts })
);
const long = (await getCallLogById("made-up-long-fallback")) as Record<string, unknown> | null;
check(
  "a long fallback is cut to 200 characters and negative attempts become 0",
  typeof long?.fallback === "string" &&
    (long.fallback as string).length === 200 &&
    long.fallbackAttempts === 0,
  JSON.stringify({ length: String(long?.fallback ?? "").length, attempts: long?.fallbackAttempts })
);

// 2. The total-size cap of the call-log artifacts.
const { getCallLogsDir } = await import("../../src/lib/usage/callLogArtifacts.ts");
const { cleanupOverflowCallLogFiles } = await import("../../src/lib/usage/callLogRotation.ts");
const logsDir = getCallLogsDir();
check("the call-log folder is inside the check's data folder", !!logsDir && logsDir.startsWith(process.env.DATA_DIR || "/nowhere"));
db.prepare("DELETE FROM call_logs").run();
const sizes = [400, 300, 200, 100]; // newest first
const relPaths: string[] = [];
sizes.forEach((size, index) => {
  const timestamp = new Date(Date.UTC(2026, 0, 10, 12, 0, 0) - index * 60_000).toISOString();
  const rel = path.posix.join("2026-01-10", `budget-${index}.json`);
  fs.mkdirSync(path.join(logsDir!, "2026-01-10"), { recursive: true });
  fs.writeFileSync(path.join(logsDir!, rel), "x".repeat(size));
  db.prepare(
    `INSERT INTO call_logs (id, timestamp, status, detail_state, artifact_relpath, artifact_size_bytes)
     VALUES (?, ?, 200, 'ready', ?, ?)`
  ).run(`budget-${index}`, timestamp, rel, size);
  relPaths.push(rel);
});
const exists = () => relPaths.map((rel) => fs.existsSync(path.join(logsDir!, rel)));
const noBudget = cleanupOverflowCallLogFiles(logsDir, 100, Number.POSITIVE_INFINITY, 0);
check("a budget of 0 means no size cap", noBudget === 0 && exists().every(Boolean), JSON.stringify(exists()));
const deleted = cleanupOverflowCallLogFiles(logsDir, 100, Number.POSITIVE_INFINITY, 750);
check(
  "over the size cap the oldest artifacts go, the newest that fit stay",
  deleted === 2 && JSON.stringify(exists()) === JSON.stringify([true, true, false, false]),
  `deleted ${deleted}, kept ${JSON.stringify(exists())}`
);
const cleared = db
  .prepare("SELECT COUNT(*) AS n FROM call_logs WHERE artifact_relpath IS NULL AND detail_state = 'missing'")
  .get() as { n: number };
check("the rows of removed artifacts no longer point at them", cleared.n === 2, `rows ${cleared.n}`);
const countFirst = cleanupOverflowCallLogFiles(logsDir, 1, Number.POSITIVE_INFINITY, 1_000_000);
check(
  "the count cap still applies with a large size cap",
  countFirst === 1 && JSON.stringify(exists()) === JSON.stringify([true, false, false, false]),
  `deleted ${countFirst}, kept ${JSON.stringify(exists())}`
);
const bounded = (() => {
  db.prepare("DELETE FROM call_logs").run();
  for (let i = 0; i < 5; i++) {
    const rel = path.posix.join("2026-01-11", `bound-${i}.json`);
    fs.mkdirSync(path.join(logsDir!, "2026-01-11"), { recursive: true });
    fs.writeFileSync(path.join(logsDir!, rel), "y".repeat(100));
    db.prepare(
      `INSERT INTO call_logs (id, timestamp, status, detail_state, artifact_relpath, artifact_size_bytes)
       VALUES (?, ?, 200, 'ready', ?, 100)`
    ).run(`bound-${i}`, new Date(Date.UTC(2026, 0, 11) - i * 1000).toISOString(), rel);
  }
  return cleanupOverflowCallLogFiles(logsDir, 100, 2, 100);
})();
check("one rotation pass deletes no more than its batch", bounded === 2, `deleted ${bounded}`);

// 3. REQUIRE_API_KEY covers the WebSocket handshake.
const { authorizeWebSocketHandshake } = await import("../../src/lib/ws/handshake.ts");
const request = () => new Request("http://127.0.0.1:20218/v1/ws");
process.env.REQUIRE_API_KEY = "true";
const strict = await authorizeWebSocketHandshake(request());
check(
  "with REQUIRE_API_KEY on, a handshake without a key is refused, also with wsAuth off",
  strict.authorized === false && strict.wsAuth === true,
  JSON.stringify(strict)
);
const badKey = await authorizeWebSocketHandshake(
  new Request("http://127.0.0.1:20218/v1/ws?api_key=made-up-key")
);
check("an unknown key is refused", badKey.authorized === false && badKey.hasCredential === true);
const badCookie = await authorizeWebSocketHandshake(
  new Request("http://127.0.0.1:20218/v1/ws", { headers: { cookie: "auth_token=made-up" } })
);
check("a forged session cookie is refused", badCookie.authorized === false);
process.env.REQUIRE_API_KEY = "false";
const open = await authorizeWebSocketHandshake(request());
check(
  "with REQUIRE_API_KEY off and wsAuth off, the handshake is open as before",
  open.authorized === true && open.wsAuth === false,
  JSON.stringify(open)
);
const opted = await authorizeWebSocketHandshake(request(), { requireAuth: true });
check("a transport that asks for auth still gets it", opted.authorized === false);
delete process.env.REQUIRE_API_KEY;

// 4. The webhook worker: one pass on an empty queue, then no timer.
const queue = await import("../../src/lib/webhooks/webhookQueue.ts");
const before = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
queue.startWebhookDeliveryWorker();
await new Promise((resolve) => setTimeout(resolve, 200));
const after = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
check("with an empty queue the webhook worker leaves no timer behind", after <= before, `timers ${before} -> ${after}`);
await queue.stopWebhookDeliveryWorker();

// 5. The request log totals without the marketplace column.
const { getCallLogTotals } = await import("../../src/lib/usage/callLogQuery.ts");
const hasBuyerColumn = (db.prepare("PRAGMA table_info(call_logs)").all() as Array<{ name: string }>).some(
  (c) => c.name === "buyer_cost_micro"
);
if (hasBuyerColumn) db.exec("ALTER TABLE call_logs DROP COLUMN buyer_cost_micro");
let totals: Record<string, unknown> | null = null;
let totalsError = "";
try {
  totals = getCallLogTotals({}) as unknown as Record<string, unknown>;
} catch (err) {
  totalsError = (err as Error).message;
}
check(
  "the request log totals work on a database without buyer_cost_micro",
  totals !== null && typeof totals.count === "number" && typeof totals.inputTokens === "number",
  totalsError || JSON.stringify(totals)
);
check(
  "the request log totals carry no buyer cost members",
  totals !== null && !("buyerCostMicro" in totals) && !("buyerCostCount" in totals)
);

process.exit(failed > 0 ? 1 : 0);
