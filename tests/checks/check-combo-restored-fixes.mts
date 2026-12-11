// Fixes of the combo and load paths that must hold on the new combo loop:
// 1. A model lock keeps the HTTP status of the failure that set it, so the answer to the client
//    is a 402 for a used-up credit, a 529 for an overloaded provider, a 502 for a bad gateway.
// 2. The combo's context filter uses the same rule as the hard gate: the known limit is the
//    window (else maxInputTokens), the requested output is not added, a small overshoot of the
//    estimate is tolerated, and earlier thinking is not counted.
// 3. A refresh interval given by response headers counts from now, also on an older limiter.
// 4. The metrics sweep forgets a combo's bypass count with its metrics.
// 5. Deleting a combo that another combo uses is refused unless the caller asks to force it.
// In-process, no network. Run from the repository root:
//   sh tests/checks/run.sh check-combo-restored-fixes.mts
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// Catch the metrics sweep's interval before any module sets it.
type Tick = () => void;
let sweep: { tick: Tick; handle: unknown } | null = null;
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = ((fn: Tick, ms?: number, ...rest: unknown[]) => {
  const handle = realSetInterval(fn, ms, ...rest);
  if (fn?.name === "combo-metrics-sweep") sweep = { tick: fn, handle };
  return handle;
}) as typeof setInterval;

const fallback = await import("../../open-sse/services/accountFallback.ts");
const gate = await import("../../open-sse/services/combo/contextOverrideGate.ts");
const structure = await import("../../open-sse/services/combo/comboStructure.ts");
const rl = await import("../../open-sse/services/rateLimitManager.ts");
const metrics = await import("../../open-sse/services/comboMetrics.ts");
const { createCombo, getComboById } = await import("../../src/lib/db/combos.ts");
const { DELETE } = await import("../../src/app/api/combos/[id]/route.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");

// 1. The lock carries the failure's status.
for (const [status, reason] of [
  [402, "quota_exhausted"],
  [529, "server_error"],
  [502, "server_error"],
] as const) {
  const connectionId = `check-lock-${status}`;
  fallback.recordModelLockoutFailure(
    "openai",
    connectionId,
    "gpt-made-up",
    reason,
    status,
    5_000
  );
  const info = fallback.getModelLockoutInfo("openai", connectionId, "gpt-made-up");
  const answer = info ? fallback.statusForModelCooldown(info.reason, info.errorCode) : null;
  check(
    `a ${status} lock answers the client with ${status}`,
    info?.errorCode === status && answer === status,
    `errorCode ${info?.errorCode ?? "none"}, answer ${answer}`
  );
}

// 2. The context filter.
const fits = (window: number | null, maxInput: number | null, input: number) =>
  gate.evaluateContextLimit(
    { contextWindow: window, maxInputTokens: maxInput },
    { estimatedInputTokens: input }
  );
check("150k input with max_tokens 64k fits a 200k window", fits(200_000, null, 150_000) === true);
check(
  "150k input fits a 200k window whose maxInputTokens hint is 100k",
  fits(200_000, 100_000, 150_000) === true
);
check("an estimate 5% over the window is tolerated", fits(200_000, null, 210_000) === true);
check("an input clearly over the window does not fit", fits(200_000, null, 240_000) === false);
check("maxInputTokens is the limit when no window is known", fits(null, 100_000, 150_000) === false);
check("no known limit gives no verdict", fits(null, null, 150_000) === null);
check("a zero limit gives no verdict", fits(0, null, 150_000) === null);
check(
  "a model with no override falls back to the catalog window",
  gate.evaluateContextLimit(
    { contextWindow: 200_000, maxInputTokens: null },
    { estimatedInputTokens: 150_000 },
    "openai/gpt-made-up"
  ) === true
);
const thinking = "t".repeat(800_000);
const long = structure.deriveRequestCompatibilityRequirements({
  model: "combo",
  max_tokens: 64_000,
  messages: [
    { role: "user", content: "hi" },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking, signature: "sig" },
        { type: "text", text: "hello" },
      ],
    },
    { role: "user", content: "again" },
  ],
});
check(
  "earlier thinking is not counted as input",
  long.estimatedInputTokens < 1_000 && long.requestedOutputTokens === 64_000,
  `${long.estimatedInputTokens} input tokens`
);
const empty = structure.deriveRequestCompatibilityRequirements({});
check("an empty body counts no input", empty.estimatedInputTokens === 0);

// 3. A header throttle on a limiter older than its reset window.
const key = `check-refill-old-${Math.random().toString(36).slice(2, 10)}`;
rl.enableRateLimitProtection(key);
await rl.withRateLimit("anthropic", key, null, async () => "warm");
await new Promise((resolve) => setTimeout(resolve, 2_500));
const headerAt = Date.now();
rl.updateFromHeaders(
  "anthropic",
  key,
  {
    "anthropic-ratelimit-requests-limit": "100",
    "anthropic-ratelimit-requests-remaining": "1",
    "anthropic-ratelimit-requests-reset": new Date(headerAt + 2_000).toISOString(),
  },
  200
);
await rl.withRateLimit("anthropic", key, null, async () => "one");
await rl.withRateLimit("anthropic", key, null, async () => "two");
const waited = Date.now() - headerAt;
check(
  "on a limiter older than the reset, the next request waits for the reset",
  waited >= 1_500 && waited < 8_000,
  `${waited} ms`
);
await rl.__resetRateLimitManagerForTests();

// 4. The sweep forgets the bypass count with the metrics.
const found = sweep as { tick: Tick; handle: unknown } | null;
check("the metrics sweep timer is set", found !== null);
metrics.recordComboRequest("reused-name", "kiro/claude-opus-5.5", {
  success: true,
  latencyMs: 10,
  strategy: "priority",
});
metrics.recordPersistedSkipBypass("reused-name");
const realNow = Date.now;
Date.now = () => realNow() + 2 * 60 * 60 * 1000;
try {
  found?.tick();
} finally {
  Date.now = realNow;
}
check(
  "an expired combo's bypass count goes with its metrics",
  metrics.getComboMetrics("reused-name") === null &&
    metrics.getPersistedSkipBypassed("reused-name") === 0,
  `bypassed ${metrics.getPersistedSkipBypassed("reused-name")}`
);
if (found) clearInterval(found.handle as never);

// 5. Deleting a combo another combo uses.
await updateSettings({ requireLogin: false });
const inner = (await createCombo({
  name: "inner-chain",
  strategy: "priority",
  models: ["openai/gpt-made-up-mini"],
})) as { id: string };
await createCombo({ name: "outer-chain", strategy: "priority", models: ["inner-chain"] });
const remove = (query: string) =>
  DELETE(new Request(`http://localhost/api/combos/${inner.id}${query}`, { method: "DELETE" }), {
    params: Promise.resolve({ id: inner.id }),
  });
const refused = await remove("");
check(
  "deleting a combo another combo uses is refused by default",
  refused.status === 409 && (await getComboById(inner.id)) != null,
  `status ${refused.status}`
);
const kept = await remove("?preserveReferences=true");
check("preserveReferences=true refuses too", kept.status === 409, `status ${kept.status}`);
const forced = await remove("?preserveReferences=false");
check(
  "preserveReferences=false forces the delete",
  forced.status === 200 && (await getComboById(inner.id)) == null,
  `status ${forced.status}`
);
const bad = await remove("?preserveReferences=maybe");
check("a malformed flag is a 400", bad.status === 400, `status ${bad.status}`);

write(failed === 0 ? "all passed" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
