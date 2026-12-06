// The request limiter of an API-key account (open-sse/services/rateLimitManager.ts) changes its
// Bottleneck settings after a response (few requests left, a 429 pause and its end, a saved
// request-queue setting). Bottleneck 2.19 stops its reservoir refresh timer on every
// updateSettings() and never starts it again, so a reservoir set to the few requests left (or to
// the 60 of a minute) is never refilled: later requests wait 15 s and get the busy 429 until the
// watchdog resets the queue after 2 min. The reservoir must refill at the time it was given.
// In-process; no network. Run from the repository root:
//   sh tests/checks/run.sh check-w2-reservoir-refill.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const rl = await import("../../open-sse/services/rateLimitManager.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
}

async function within(p: Promise<unknown>, ms: number): Promise<string> {
  return Promise.race([
    p.then(
      (v) => String(v),
      (err: Error) => `error: ${String(err?.message).slice(0, 60)}`
    ),
    new Promise<string>((resolve) => setTimeout(() => resolve(`still waiting after ${ms} ms`), ms)),
  ]);
}

// An Anthropic key told "1 of 100 requests left, the window resets in 2 s".
const alpha = `check-refill-${Math.random().toString(36).slice(2, 10)}`;
rl.enableRateLimitProtection(alpha);
rl.updateFromHeaders(
  "anthropic",
  alpha,
  {
    "anthropic-ratelimit-requests-limit": "100",
    "anthropic-ratelimit-requests-remaining": "1",
    "anthropic-ratelimit-requests-reset": new Date(Date.now() + 2_000).toISOString(),
  },
  200
);
const start = Date.now();
const first = await within(
  rl.withRateLimit("anthropic", alpha, null, async () => "one"),
  2_000
);
check("the last request left goes at once", first === "one", first);
const second = await within(
  rl.withRateLimit("anthropic", alpha, null, async () => "two"),
  8_000
);
const waited = Date.now() - start;
check(
  "the next request goes once the window resets",
  second === "two" && waited >= 1_000 && waited < 8_000,
  `${second}; ${waited} ms`
);

// An OpenAI-format key told "2 of 100 left, reset in 1 s" after an earlier update of its
// settings (a near-capacity warning): the refill still comes.
const beta = `check-refill-${Math.random().toString(36).slice(2, 10)}`;
rl.enableRateLimitProtection(beta);
rl.updateFromHeaders("openai", beta, { "x-ratelimit-over-limit": "yes" }, 200);
rl.updateFromHeaders(
  "openai",
  beta,
  {
    "x-ratelimit-limit-requests": "100",
    "x-ratelimit-remaining-requests": "0",
    "x-ratelimit-reset-requests": "1s",
  },
  200
);
const betaStart = Date.now();
const third = await within(
  rl.withRateLimit("openai", beta, null, async () => "three"),
  8_000
);
check(
  "a key with no request left goes again after its reset",
  third === "three" && Date.now() - betaStart < 8_000,
  `${third}; ${Date.now() - betaStart} ms`
);

await rl.__resetRateLimitManagerForTests();
process.exit(failed > 0 ? 1 : 0);
