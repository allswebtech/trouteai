// Antigravity: the wait before a same-URL retry after a 429 ends when the client cancels, as
// the base executor's wait already does. Before, it slept the whole Retry-After (up to 60 s, up
// to three times per URL) after the client had left, and held the request that long. The next
// send then rejects at once with the abort error, as it did after the full wait. Without a
// cancel the wait lasts as before.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-antigravity-wait-abort.mts
const { AntigravityExecutor } = await import("../../open-sse/executors/antigravity.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const guard = setTimeout(() => {
  console.log("FAIL  the check did not finish within 30 s");
  process.exit(1);
}, 30_000);

// Fake fetch, set after the import: nothing in these cases may reach the network.
let fetchCalls = 0;
globalThis.fetch = (async () => {
  fetchCalls++;
  return new Response("{}", { status: 500 });
}) as typeof fetch;

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
type Handler = { handleAntigravityRateLimit(ctx: unknown): Promise<{ action: string }> };

async function rateLimit(headers: Record<string, string>, cancelAfterMs: number | null) {
  const executor = new AntigravityExecutor() as unknown as Handler;
  const controller = new AbortController();
  // Not JSON: the error-body path finds no retry time and the 429 backoff applies.
  const response = new Response("made-up rate limit text", { status: 429, headers });
  const started = Date.now();
  const timer = cancelAfterMs === null ? null : setTimeout(() => controller.abort(), cancelAfterMs);
  const outcome = await executor.handleAntigravityRateLimit({
    response,
    finalHeaders: {},
    url: "https://example.invalid/v1internal:streamGenerateContent?alt=sse",
    model: "gemini-example",
    headers: {},
    transformedBody: {},
    credentials: {},
    stream: true,
    signal: controller.signal,
    log: quiet,
    accountId: "account-example",
    creditsMode: "off",
    creditsRetryState: { attempted: false },
    urlIndex: 0,
    retryAttemptsByUrl: { 0: 0 },
    fallbackCount: 1,
  });
  if (timer) clearTimeout(timer);
  return { action: outcome.action, ms: Date.now() - started };
}

{
  const { action, ms } = await rateLimit({ "retry-after": "5" }, 50);
  check("retry-after 5 s, cancel at 50 ms: still a same-URL retry", action === "retrySameUrl");
  check("retry-after 5 s, cancel at 50 ms: the wait ends at the cancel", ms < 1000, `${ms} ms`);
}

{
  const { action, ms } = await rateLimit({}, 50);
  check("no retry-after (2 s backoff), cancel at 50 ms: same-URL retry", action === "retrySameUrl");
  check("no retry-after (2 s backoff), cancel at 50 ms: the wait ends", ms < 1000, `${ms} ms`);
}

{
  const { action, ms } = await rateLimit({ "retry-after": "1" }, null);
  check("retry-after 1 s, no cancel: same-URL retry", action === "retrySameUrl");
  check("retry-after 1 s, no cancel: the full wait as before", ms >= 950, `${ms} ms`);
}

check("no request left the process", fetchCalls === 0, `fetch calls ${fetchCalls}`);

clearTimeout(guard);
console.log(
  failed === 0 ? "antigravity wait abort: all passed" : `antigravity wait abort: ${failed} failed`
);
process.exit(failed === 0 ? 0 : 1);
