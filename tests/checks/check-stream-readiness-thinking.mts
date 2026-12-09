// Stream readiness for reasoning turns:
//   - an explicitly-requested extended-thinking model alias (…-thinking…) gets the +30s
//     reasoning readiness budget on any provider, so its cold warm-up is not cut off (T429);
//   - a non-empty thought signature (Gemini thoughtSignature, Claude signature delta) counts as
//     reasoning progress for the empty-output guard, while a bare empty signature does not (T305).
// Fake data only; no network.
//   sh tests/checks/run.sh check-stream-readiness-thinking.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { resolveStreamReadinessTimeout } = await import("../../open-sse/utils/streamReadinessPolicy.ts");
const { hasUsefulStreamContent } = await import("../../open-sse/utils/streamReadiness.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

// --- T429: extended-thinking readiness bump ---
{
  const r = resolveStreamReadinessTimeout({
    baseTimeoutMs: 80_000,
    provider: "openai",
    model: "gpt-5.6-luna-free-thinking",
  });
  check(
    "extended-thinking model gets +30s on a plain provider",
    r.reasons.includes("extended_thinking") && r.timeoutMs === 110_000,
    `${r.timeoutMs} ${r.reasons.join("|")}`
  );
}
{
  const r = resolveStreamReadinessTimeout({
    baseTimeoutMs: 80_000,
    provider: "claude",
    model: "claude-opus-4-6-thinking-1m",
  });
  check("thinking alias with a trailing segment detected", r.reasons.includes("extended_thinking"));
}
{
  const r = resolveStreamReadinessTimeout({
    baseTimeoutMs: 80_000,
    provider: "openai",
    model: "gpt-5.6-luna",
  });
  check(
    "non-thinking model has no extended_thinking bump",
    !r.reasons.includes("extended_thinking") && r.timeoutMs === 80_000
  );
}
{
  // "thinking" only as an inner non-token substring must not trigger (e.g. "rethinking").
  const r = resolveStreamReadinessTimeout({
    baseTimeoutMs: 80_000,
    provider: "openai",
    model: "model-rethinking-v2",
  });
  check("inner substring does not trigger", !r.reasons.includes("extended_thinking"));
}
{
  // The clamp still applies: a huge extended-thinking payload cannot exceed maxTimeoutMs.
  const r = resolveStreamReadinessTimeout({
    baseTimeoutMs: 170_000,
    provider: "openai",
    model: "x-thinking",
  });
  check("extended_thinking bump respects maxTimeoutMs clamp", r.timeoutMs <= 180_000);
}

// --- T305: thought signature as reasoning progress for the empty-output guard ---
check(
  "Gemini thoughtSignature counts as useful",
  hasUsefulStreamContent('data: {"candidates":[{"content":{"parts":[{"thoughtSignature":"abc"}]}}]}\n') === true
);
check(
  "Claude signature delta counts as useful",
  hasUsefulStreamContent('data: {"type":"content_block_delta","delta":{"type":"signature_delta","signature":"sig123"}}\n') === true
);
check(
  "bare empty signature is not useful",
  hasUsefulStreamContent('data: {"choices":[{"delta":{"signature":""}}]}\n') === false
);
check(
  "readable text still counts (regression)",
  hasUsefulStreamContent('data: {"choices":[{"delta":{"content":"hi"}}]}\n') === true
);
check(
  "a truly empty frame is still not useful",
  hasUsefulStreamContent('data: {"choices":[{"delta":{}}]}\n') === false
);

process.stdout.write(failed === 0 ? "PASS  all\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
