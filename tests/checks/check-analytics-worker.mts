// The usage report (GET /api/usage/analytics, behind Costs, Budget, Usage and API Manager) runs
// its scans on a worker thread with a read-only connection, so a large usage history no longer
// holds the server's event loop: on a copy shaped like a busy install one Costs overview held
// every other request for 25 s. This check seeds a throwaway database and asks:
// - the worker's answer is the same JSON as the in-process one, for the Costs overview (UTC and
//   another time zone, with presets), one key's breakdown, and API Manager's per-key view;
// - while the worker builds a report, a 10 ms timer on the server's thread keeps running; the
//   in-process report stalls it (the old behaviour, kept for databases a worker cannot open);
// - the worker never writes: the database file and its write-ahead log are unchanged by it.
// In process, no server, no network:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-analytics-worker.mts
import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";

const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

if (!process.env.DATA_DIR) throw new Error("DATA_DIR must be set");
// Every report computed afresh (the route keeps slow reports for 60 s otherwise).
process.env.TROUTEAI_ANALYTICS_CACHE_TTL_MS = "0";

const { getDbInstance, SQLITE_FILE } = await import("../../src/lib/db/core.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const { GET } = await import("../../src/app/api/usage/analytics/route.ts");
const client = await import("../../src/lib/usage/analyticsRowsClient.ts");
await updateSettings({ requireLogin: false });

// ── Seed: 40,000 usage rows over 20 days, a few call logs, two older day summaries ──
const db = getDbInstance();
const providers = ["kiro", "kiro", "claude", "openrouter", "groq"];
const models: Record<string, string[]> = {
  kiro: ["claude-opus-5.5", "claude-sonnet-5.5"],
  claude: ["claude-opus-5-5"],
  openrouter: ["vendor/model-a"],
  groq: ["model-b"],
};
let seed = 7;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const pick = <T,>(list: T[]) => list[Math.floor(rnd() * list.length)];
const now = Date.now();
// The 1d/7d/30d/90d ranges roll with the clock. No row lies within 20 minutes after one of their
// edges, so no row leaves a window between the two reports being compared.
const edges = [1, 7, 30, 90].map((days) => now - days * 86_400_000);
const nearEdge = (ms: number) => edges.some((edge) => ms >= edge && ms < edge + 20 * 60_000);
const when = () => {
  for (;;) {
    const ms = now - Math.floor(rnd() * 20 * 86_400_000);
    if (!nearEdge(ms)) return new Date(ms).toISOString();
  }
};
const evidence =
  '{"input":{"source":"reported"},"output":{"source":"reported"},"cacheRead":{"source":"unknown"},"cacheCreation":{"source":"unknown"}}';
const addUsage = db.prepare(
  `INSERT INTO usage_history (provider, model, connection_id, account_key, account_label, api_key_id,
     api_key_name, tokens_input, tokens_output, tokens_cache_read, tokens_reasoning, service_tier,
     status, success, latency_ms, ttft_ms, combo_strategy, endpoint, timestamp, provider_credits,
     calculated_cost_usd, usage_evidence, usage_provenance)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'standard', ?, ?, ?, ?, 'priority', '/v1/messages', ?, ?, ?, ?, ?)`
);
const addCall = db.prepare(
  `INSERT INTO call_logs (id, timestamp, method, path, status, model, requested_model, provider,
     duration, tokens_in, tokens_out, combo_name, fallback, fallback_attempts)
   VALUES (?, ?, 'POST', '/v1/messages', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
);
db.transaction(() => {
  for (let i = 0; i < 40_000; i++) {
    const provider = pick(providers);
    const model = pick(models[provider]);
    const connection = `conn-${Math.floor(rnd() * 12)}`;
    const key = rnd() < 0.01 ? null : `key-${Math.floor(rnd() * 4)}`;
    const ok = rnd() > 0.03;
    const ts = when();
    addUsage.run(
      provider,
      model,
      connection,
      `connection:${provider}:${connection}`,
      `account ${connection}`,
      key,
      key ? `name of ${key}` : null,
      1000 + Math.floor(rnd() * 200_000),
      10 + Math.floor(rnd() * 8000),
      rnd() < 0.5 ? Math.floor(rnd() * 100_000) : null,
      rnd() < 0.3 ? Math.floor(rnd() * 2000) : 0,
      ok ? "200" : "429",
      ok ? 1 : 0,
      500 + Math.floor(rnd() * 60_000),
      200 + Math.floor(rnd() * 5000),
      ts,
      provider === "kiro" ? 0.65 + rnd() * 0.2 : null,
      provider === "openrouter" ? rnd() * 0.05 : null,
      evidence,
      ok ? "reported" : null
    );
  }
  for (let i = 0; i < 3000; i++) {
    const provider = pick(providers);
    const model = pick(models[provider]);
    addCall.run(
      `call-${i}`,
      when(),
      rnd() < 0.97 ? 200 : 502,
      model,
      rnd() < 0.9 ? model : "auto",
      provider,
      500 + Math.floor(rnd() * 60_000),
      1000 + Math.floor(rnd() * 100_000),
      10 + Math.floor(rnd() * 4000),
      rnd() < 0.5 ? "auto" : null,
      rnd() < 0.05 ? "next-account" : null,
      rnd() < 0.05 ? 1 : 0
    );
  }
  const addSummary = db.prepare(
    `INSERT INTO daily_usage_summary (provider, model, date, total_requests, total_input_tokens, total_output_tokens)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  const old = (days: number) => new Date(now - days * 86_400_000).toISOString().slice(0, 10);
  addSummary.run("kiro", "claude-opus-5.5", old(70), 420, 4_200_000, 42_000);
  addSummary.run("groq", "model-b", old(75), 12, 120_000, 1_200);
})();
db.pragma("wal_checkpoint(PASSIVE)");

// ── The same report from the worker and in-process ─────────────────────────
async function report(query: string, inline: boolean) {
  if (inline) process.env.TROUTEAI_ANALYTICS_WORKER = "0";
  else delete process.env.TROUTEAI_ANALYTICS_WORKER;
  // A 10 ms timer on this thread: its longest gap is how long the report held the event loop.
  let last = performance.now();
  let longest = 0;
  const timer = setInterval(() => {
    const t = performance.now();
    longest = Math.max(longest, t - last);
    last = t;
  }, 10);
  const started = performance.now();
  const res = await (GET as (request: Request) => Promise<Response>)(
    new Request(`http://127.0.0.1:20128/api/usage/analytics?${query}`)
  );
  const body = await res.text();
  const ms = performance.now() - started;
  clearInterval(timer);
  longest = Math.max(longest, performance.now() - last);
  let json: unknown = null;
  try {
    json = JSON.parse(body);
  } catch {
    json = body;
  }
  return { status: res.status, json, ms: Math.round(ms), heldMs: Math.round(longest) };
}

const filesBefore = () =>
  [SQLITE_FILE as string, `${SQLITE_FILE}-wal`].map((f) =>
    fs.existsSync(f) ? `${fs.statSync(f).size}:${fs.statSync(f).mtimeMs}` : "none"
  );

const queries: Array<[string, string]> = [
  [
    "Costs overview (UTC, presets)",
    "range=30d&timeZone=UTC&presets=1d%2C7d%2C30d&includeFlatRateEstimates=true",
  ],
  [
    "Costs overview (Asia/Kolkata, presets)",
    "range=7d&timeZone=Asia%2FKolkata&presets=1d%2C7d%2C30d&includeFlatRateEstimates=true",
  ],
  ["one key's breakdown (Budget)", "range=30d&apiKeyIds=key-1"],
  ["API Manager's per-key view", "range=all&view=apiKeys"],
  ["a range that reaches the day summaries", "range=90d&timeZone=UTC"],
];

// Warm both paths once (module loading, the worker's start) so the timings compare scans.
await report(queries[0][1], false);
await report(queries[0][1], true);

let workerHeld = 0;
let inlineHeld = 0;
for (const [name, query] of queries) {
  const before = filesBefore();
  const fromWorker = await report(query, false);
  const after = filesBefore();
  const inline = await report(query, true);
  workerHeld = Math.max(workerHeld, fromWorker.heldMs);
  if (name.startsWith("Costs overview (UTC")) inlineHeld = inline.heldMs;
  check(
    `${name}: both answer 200`,
    fromWorker.status === 200 && inline.status === 200,
    `${fromWorker.status} / ${inline.status}`
  );
  check(
    `${name}: the worker's report is the same JSON as the in-process one`,
    isDeepStrictEqual(fromWorker.json, inline.json),
    `${JSON.stringify(fromWorker.json).length} / ${JSON.stringify(inline.json).length} chars`
  );
  check(
    `${name}: the worker wrote nothing (database and log unchanged)`,
    isDeepStrictEqual(before, after),
    `${before.join(" ")} -> ${after.join(" ")}`
  );
  write(
    `      ${name}: worker ${fromWorker.ms} ms (loop held ${fromWorker.heldMs} ms), in-process ${inline.ms} ms (loop held ${inline.heldMs} ms)`
  );
}
const overview = (await report(queries[0][1], false)).json as {
  summary?: { totalRequests?: number };
  presetSummaries?: Record<string, unknown>;
};
check(
  "the overview counts the 40,000 seeded requests and its three presets",
  overview?.summary?.totalRequests === 40_000 &&
    Object.keys(overview?.presetSummaries ?? {}).length === 3,
  `${overview?.summary?.totalRequests} requests`
);
check(
  "the in-process overview held the event loop for a while (the seed is big enough to tell)",
  inlineHeld >= 150,
  `${inlineHeld} ms`
);
check(
  "while the worker built each report the server's thread stayed free (under 100 ms)",
  workerHeld < 100,
  `longest gap ${workerHeld} ms`
);
check("a worker ran and said it was ready", client.analyticsRowsWorkerStateForTests().ready);

client.stopAnalyticsRowsWorkerForTests();
write(failed === 0 ? "all passed" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
