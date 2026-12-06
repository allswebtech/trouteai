// Patterns that read an upstream error body (a provider's answer, any size) must finish in
// linear time: Node runs them on the one thread that serves every request. Each case: the same
// result as the old expression on real error texts, and a long crafted body that finishes under
// a bound (the old expression took seconds). Run from the repository root:
//   sh tests/checks/run.sh check-w2-error-patterns.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};

const { isContextOverflow, classifyProviderError } = await import(
  "../../open-sse/services/errorClassifier.ts"
);

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
}
const timeMs = (fn: () => unknown) => {
  const start = performance.now();
  fn();
  return performance.now() - start;
};
const BOUND_MS = 500;

// ── context overflow (errorClassifier.ts CONTEXT_OVERFLOW_SIGNALS) ──────────────────────────
{
  const oldOverflow = new RegExp(
    [
      "context overflow",
      "prompt too large",
      "context window",
      "maximum context",
      "exceeds context",
      "input too long",
      "token limit",
      "too many tokens",
      "context length",
      "exceed.*context",
      "messages exceed",
    ].join("|"),
    "i"
  );
  const texts = [
    "Input tokens exceed the configured limit of 272000 tokens. Your messages resulted in 300000 tokens. Please reduce the length of the messages or use a model with a larger context window.",
    "Your input exceeds the context window of this model. Please adjust your input and try again.",
    "This model's maximum context length is 128000 tokens.",
    "The request exceeds the model's context limit",
    "Request exceeds\nthe context",
    "messages exceed the limit",
    "prompt is too long: 210000 tokens > 200000 maximum",
    "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).",
    "Improperly formed request.",
    "",
  ];
  const diff = texts.filter((t) => oldOverflow.test(t) !== isContextOverflow(t));
  check(
    `context overflow: the same answer as before on ${texts.length} real error texts`,
    diff.length === 0,
    diff.map((t) => JSON.stringify(t)).join(", ")
  );

  const crafted = "exceed ".repeat(16_000);
  const ms = timeMs(() => classifyProviderError(400, crafted, "openai"));
  check(
    `context overflow: a ${crafted.length}-character 400 body is classified in under ${BOUND_MS} ms`,
    ms < BOUND_MS,
    `${Math.round(ms)} ms`
  );
}

// ── thinking budget range (learnedThinkingCaps.ts parseThinkingBudgetMax) ──────────────────
// base.ts reads it on every 400 answer of an upstream while a request is still open.
{
  const { parseThinkingBudgetMax } = await import(
    "../../open-sse/services/learnedThinkingCaps.ts"
  );
  const oldBudget =
    /thinking_?budget[^\d-]*(?:must be in the range|range)[^\d-]*\[\s*-?\d+\s*,\s*(\d+)\s*\]/i;
  const oldParse = (t: string) => {
    const m = oldBudget.exec(t);
    return m ? Number(m[1]) : null;
  };
  const texts = [
    "thinking_budget must be in the range [-1, 65535]",
    "thinkingBudget must be in the range [-1, 24576]",
    '{"error":{"code":400,"message":"GenerateContentRequest.generation_config.thinking_config.thinking_budget: thinking_budget must be in the range [-1, 65535]","status":"INVALID_ARGUMENT"}}',
    "thinking_budget: range [ 0 , 32768 ]",
    "Thinking_Budget out of range [-1,8192]",
    "thinking budget must be in the range [-1, 65535]",
    "thinking_budget must be in the range 0 to 65535",
    "unrelated 400",
  ];
  const diff = texts.filter((t) => oldParse(t) !== parseThinkingBudgetMax(t));
  check(
    `thinking budget: the same maximum as before on ${texts.length} real error texts`,
    diff.length === 0,
    diff.map((t) => JSON.stringify(t)).join(", ")
  );

  const crafted = `thinking_budget ${"range ".repeat(16_000)}`;
  const ms = timeMs(() => parseThinkingBudgetMax(crafted));
  check(
    `thinking budget: a ${crafted.length}-character 400 body is read in under ${BOUND_MS} ms`,
    ms < BOUND_MS,
    `${Math.round(ms)} ms`
  );
}

process.exit(failed > 0 ? 1 : 0);
