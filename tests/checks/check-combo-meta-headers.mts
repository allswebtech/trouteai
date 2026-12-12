// The X-TRouteAI-* answer headers and the SSE meta comment (src/domain/trouteaiResponseMeta.ts):
// - the context window of the model that answered is sent when it is known and a positive whole
//   number, and left out otherwise;
// - tokens per second count the generation only (total latency less the first-token wait), and
//   are left out when the first-token wait is unknown, the window is too short, or the rate is
//   not plausible; a rate the usage already carries is used when the wait is unknown;
// - the requested model and the fallback reason stay.
// In-process, no network. Run from the repository root:
//   sh tests/checks/run.sh check-combo-meta-headers.mts
const meta = await import("../../src/domain/trouteaiResponseMeta.ts");
const { TROUTEAI_RESPONSE_HEADERS: H } = await import("../../src/shared/constants/headers.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const build = meta.buildTRouteAIResponseMetaHeaders;
const usage = { prompt_tokens: 10, completion_tokens: 100 };

{
  const h = build({ contextWindow: 200000, usage });
  check("a known context window is sent", h[H.contextWindow] === "200000", h[H.contextWindow]);
}
for (const value of [0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, undefined]) {
  const h = build({ contextWindow: value as number | undefined, usage });
  check(`context window ${String(value)} is left out`, !(H.contextWindow in h), h[H.contextWindow]);
}

{
  const h = build({ latencyMs: 2000, ttftMs: 1000, usage });
  check(
    "100 tokens in 1 s after the first token: 100.000 per second",
    h[H.tokensPerSecond] === "100.000",
    h[H.tokensPerSecond]
  );
}
{
  const h = build({ latencyMs: 2000, usage });
  check("no first-token time: no rate", !(H.tokensPerSecond in h), h[H.tokensPerSecond]);
}
{
  const h = build({ latencyMs: 2000, ttftMs: 1900, usage });
  check("a 100 ms window: no rate", !(H.tokensPerSecond in h), h[H.tokensPerSecond]);
}
{
  const h = build({ latencyMs: 1500, ttftMs: 1000, usage: { completion_tokens: 50000 } });
  check("an implausible rate is left out", !(H.tokensPerSecond in h), h[H.tokensPerSecond]);
}
{
  const h = build({ latencyMs: 1000, ttftMs: 2000, usage });
  check("a first-token time after the end: no rate", !(H.tokensPerSecond in h));
}
{
  const h = build({ latencyMs: 2000, usage: { ...usage, tokens_per_second: 42.5 } });
  check(
    "the usage's own rate is used when the first-token time is unknown",
    h[H.tokensPerSecond] === "42.500",
    h[H.tokensPerSecond]
  );
}
{
  const h = build({ latencyMs: 2000, ttftMs: 1000, usage: null });
  check("no usage: no rate and no error", !(H.tokensPerSecond in h));
}
{
  const h = build({ requestedModel: "smart", fallback: "quota", usage });
  check(
    "requested model and fallback reason stay",
    h[H.requestedModel] === "smart" && h[H.fallback] === "quota",
    `${h[H.requestedModel]} ${h[H.fallback]}`
  );
}
{
  const comment = meta.buildTRouteAISseMetadataComment({
    latencyMs: 3000,
    ttftMs: 1000,
    contextWindow: 128000,
    usage,
  });
  check(
    "the SSE comment carries the rate and the window",
    comment.includes(`: ${H.tokensPerSecond.toLowerCase()}=50.000`) &&
      comment.includes(`: ${H.contextWindow.toLowerCase()}=128000`),
    comment.replace(/\n/g, " | ")
  );
}

process.stdout.write(failed === 0 ? "all passed\n" : `${failed} failed\n`);
process.exit(failed ? 1 : 0);
