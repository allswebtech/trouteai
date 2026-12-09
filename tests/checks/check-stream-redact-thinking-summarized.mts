// A Claude request that explicitly asks for readable summarized thinking
// (`thinking.display: "summarized"`) must not keep the redact-thinking-* beta we add on our
// own, because that beta blanks the thinking text. The strip runs for API-key requests, leaves
// an OAuth request's wire fingerprint intact, and never touches a redact beta the client itself
// negotiated. Fake data only; no network.
//   sh tests/checks/run.sh check-stream-redact-thinking-summarized.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const {
  stripRedactThinkingBetaForVisibleThinking,
  shouldSuppressRedactThinking,
  requestsSummarizedThinking,
} = await import("../../open-sse/executors/base/redactThinkingBeta.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const BETA = "interleaved-thinking-2025-05-14,redact-thinking-2026-02-12,effort-2025-11-24";
const summarized = () => ({
  model: "claude-sonnet-5",
  thinking: { type: "enabled", display: "summarized" },
});

// API-key summarized request → redact token stripped, others kept.
{
  const headers: Record<string, string> = { "anthropic-beta": BETA };
  const changed = stripRedactThinkingBetaForVisibleThinking(headers, summarized(), null, {});
  check(
    "api-key summarized strips redact beta",
    changed &&
      !headers["anthropic-beta"].includes("redact-thinking") &&
      headers["anthropic-beta"].includes("interleaved-thinking-2025-05-14") &&
      headers["anthropic-beta"].includes("effort-2025-11-24")
  );
}

// OAuth request → header untouched (fingerprint preserved).
{
  const headers: Record<string, string> = { "anthropic-beta": BETA };
  const changed = stripRedactThinkingBetaForVisibleThinking(headers, summarized(), null, {
    claudeOAuth: true,
  });
  check("oauth request keeps redact beta", !changed && headers["anthropic-beta"] === BETA);
}

// Client negotiated its own redact beta → untouched.
{
  const headers: Record<string, string> = { "anthropic-beta": BETA };
  const changed = stripRedactThinkingBetaForVisibleThinking(headers, summarized(), {
    "anthropic-beta": "redact-thinking-2026-02-12",
  });
  check(
    "client-negotiated redact beta kept",
    !changed && headers["anthropic-beta"].includes("redact-thinking")
  );
}

// display "updates" (not summarized) → untouched.
{
  const headers: Record<string, string> = { "anthropic-beta": BETA };
  const body = { model: "m", thinking: { type: "enabled", display: "updates" } };
  check(
    "non-summarized display keeps redact beta",
    stripRedactThinkingBetaForVisibleThinking(headers, body, null) === false &&
      headers["anthropic-beta"].includes("redact-thinking")
  );
}

// No thinking at all → untouched.
{
  const headers: Record<string, string> = { "anthropic-beta": BETA };
  check(
    "no thinking keeps redact beta",
    stripRedactThinkingBetaForVisibleThinking(headers, { model: "m" }, null) === false
  );
}

// Operator disables the beta via env even without summarized.
{
  const headers: Record<string, string> = { "anthropic-beta": BETA };
  const changed = stripRedactThinkingBetaForVisibleThinking(headers, { model: "m" }, null, {
    env: { TROUTEAI_REDACT_THINKING: "false" },
  });
  check(
    "env opt-out strips redact beta",
    changed && !headers["anthropic-beta"].includes("redact-thinking")
  );
}

// Case-insensitive header key and token.
{
  const headers: Record<string, string> = {
    "Anthropic-Beta": "REDACT-THINKING-2026-02-12,fast-mode-2026-02-01",
  };
  const changed = stripRedactThinkingBetaForVisibleThinking(headers, summarized(), null);
  check(
    "case-insensitive key + token",
    changed && !headers["Anthropic-Beta"].toLowerCase().includes("redact-thinking")
  );
}

// redact-thinking as the only token: the header is removed, never left as an empty string
{
  const headers: Record<string, string> = { "Anthropic-Beta": "redact-thinking-2026-02-12" };
  const changed = stripRedactThinkingBetaForVisibleThinking(headers, summarized(), null, {});
  check(
    "only-token header removed, not left empty",
    changed && !("Anthropic-Beta" in headers) && Object.keys(headers).length === 0,
    JSON.stringify(headers)
  );
}

// predicate sanity
check("requestsSummarizedThinking true", requestsSummarizedThinking(summarized()) === true);
check(
  "requestsSummarizedThinking false for updates",
  requestsSummarizedThinking({ thinking: { display: "updates" } }) === false
);
check(
  "shouldSuppress respects client negotiation",
  shouldSuppressRedactThinking(summarized(), "redact-thinking-2026-02-12") === false
);

process.stdout.write(failed === 0 ? "PASS  all\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
