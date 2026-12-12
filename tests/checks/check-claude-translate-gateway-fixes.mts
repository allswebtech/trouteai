// Gateway fixes around Claude-format traffic:
// - auto-learn also reads Anthropic's "`X` is deprecated for this model" wording, and never
//   learns a field whose removal changes the request (config/providerFieldStrips.ts);
// - a positive client max_tokens is not raised to 4096 for reasoning models
//   (executors/default.ts ensureThinkingBudget);
// - format detection takes a relative endpoint and the kebab-case anthropic-version field
//   (services/provider.ts);
// - classifier compat "always" answers only Claude Code's classifier request
//   (handlers/chatCore/claudeClassifierCompat.ts);
// - word obfuscation leaves a turn with signed thinking untouched (services/systemTransforms.ts,
//   services/claudeCodeObfuscation.ts).
// No network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-gateway-fixes.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { detectUnsupportedParam } = await import("../../open-sse/config/providerFieldStrips.ts");
const { DefaultExecutor } = await import("../../open-sse/executors/default.ts");
const { detectFormat, detectFormatFromUrl } = await import("../../open-sse/services/provider.ts");
const { shouldDefaultAllowClassifier } =
  await import("../../open-sse/handlers/chatCore/claudeClassifierCompat.ts");
const { applyTransformPipeline } = await import("../../open-sse/services/systemTransforms.ts");
const { obfuscateInBody, setSensitiveWords } =
  await import("../../open-sse/services/claudeCodeObfuscation.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const json = (v: unknown) => JSON.stringify(v);

// ── auto-learn wording ───────────────────────────────────────────────────────
const anthropicDeprecated = json({
  type: "error",
  error: { type: "invalid_request_error", message: "`temperature` is deprecated for this model." },
});
check(
  "the deprecated wording names the parameter",
  detectUnsupportedParam(anthropicDeprecated) === "temperature",
  String(detectUnsupportedParam(anthropicDeprecated))
);
check(
  "the unsupported wording still works",
  detectUnsupportedParam("Unsupported parameter: top_k") === "top_k"
);
check(
  "unsupported wins when both are in the body",
  detectUnsupportedParam("Unsupported parameter: top_k. `temperature` is deprecated") === "top_k"
);
check(
  "a deprecated name without backticks is prose, not a parameter",
  detectUnsupportedParam("temperature is deprecated for this model") === null
);
for (const field of ["model", "messages", "input", "contents", "system", "stream", "Messages"]) {
  check(
    `${field} is never learned`,
    detectUnsupportedParam(`\`${field}\` is deprecated for this model`) === null &&
      detectUnsupportedParam(`Unsupported parameter: ${field}`) === null
  );
}
for (const field of ["__proto__", "constructor", "prototype"]) {
  check(`${field} is never learned`, detectUnsupportedParam(`\`${field}\` is deprecated`) === null);
}
check("empty and non-text bodies give null", detectUnsupportedParam("") === null);
check(
  "a non-string body gives null",
  detectUnsupportedParam(undefined as unknown as string) === null
);
{
  // Linear on a long hostile body.
  const hostile = "`" + "a".repeat(200_000) + " is deprecate";
  const t0 = performance.now();
  detectUnsupportedParam(hostile);
  const ms = performance.now() - t0;
  check("a 200 kB hostile body is scanned quickly", ms < 200, `${ms.toFixed(1)} ms`);
}

// ── thinking floor ───────────────────────────────────────────────────────────
const executor = new DefaultExecutor("kilocode");
const reasoningModel = "deepseek/deepseek-v4-pro-0813";
const floor = (body: Record<string, unknown>) =>
  executor.ensureThinkingBudget({ model: reasoningModel, ...body }, reasoningModel);
check(
  "a client max_tokens below 4096 stays as sent",
  floor({ reasoning_effort: "high", max_tokens: 512 }).max_tokens === 512
);
check(
  "a client max_completion_tokens below 4096 stays as sent",
  floor({ reasoning_effort: "high", max_completion_tokens: 900 }).max_completion_tokens === 900
);
{
  // An absent cap is not made a 4096 ceiling: that cut long reasoning answers short. Only a
  // zero or negative cap, which the upstream refuses, is repaired.
  const sent = floor({ reasoning_effort: "high" });
  check(
    "a missing cap stays missing",
    !("max_tokens" in sent) && !("max_completion_tokens" in sent),
    JSON.stringify(sent)
  );
}
check(
  "a zero cap still gets the floor",
  floor({ reasoning_effort: "high", max_tokens: 0 }).max_tokens === 4096
);
check(
  "a negative cap still gets the floor",
  floor({ reasoning_effort: "high", max_tokens: -5 }).max_tokens === 4096
);
check(
  "reasoning off leaves the body alone",
  floor({ reasoning_effort: "none", max_tokens: 100 }).max_tokens === 100
);

// ── format detection ─────────────────────────────────────────────────────────
const plainUser = { messages: [{ role: "user", content: "validate this model" }] };
check(
  "a relative /v1/messages endpoint is claude",
  detectFormatFromUrl(plainUser, "/v1/messages") === "claude"
);
check(
  "a full URL still works",
  detectFormatFromUrl(plainUser, "http://127.0.0.1:20017/v1/messages") === "claude"
);
check(
  "a relative chat endpoint is openai",
  detectFormatFromUrl(plainUser, "/v1/chat/completions") === "openai"
);
let threw = false;
let fromBad = "";
try {
  fromBad = detectFormatFromUrl(plainUser, "http://[bad");
  detectFormatFromUrl(plainUser, undefined);
  detectFormatFromUrl(plainUser, "");
} catch {
  threw = true;
}
check("a malformed, empty or missing URL does not throw", !threw, fromBad);
check(
  "the kebab-case anthropic-version field means claude",
  detectFormat({ ...plainUser, "anthropic-version": "2023-06-01" }) === "claude"
);
check(
  "the kebab-case field with text blocks means claude",
  detectFormat({
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    "anthropic-version": "2023-06-01",
  }) === "claude"
);
check("without any marker a plain body stays openai", detectFormat(plainUser) === "openai");

// ── classifier compat ────────────────────────────────────────────────────────
const classifierBody = {
  system: [{ type: "text", text: "You are a security monitor for autonomous AI coding agents." }],
  messages: [{ role: "user", content: "x" }],
};
const chatBody = {
  system: "You are a helpful assistant",
  messages: [{ role: "user", content: "x" }],
};
check(
  '"always" answers the classifier request',
  shouldDefaultAllowClassifier("claude", classifierBody, "always") === true
);
check(
  '"always" no longer swallows an ordinary chat request',
  shouldDefaultAllowClassifier("claude", chatBody, "always") === false
);
check(
  '"always" no longer swallows a request without a system prompt',
  shouldDefaultAllowClassifier("claude", { messages: [] }, "always") === false
);
check(
  '"auto" is unchanged',
  shouldDefaultAllowClassifier("claude", classifierBody, "auto") === true &&
    shouldDefaultAllowClassifier("claude", chatBody, "auto") === false
);
check(
  '"off" never answers',
  shouldDefaultAllowClassifier("claude", classifierBody, "off") === false
);
check(
  "a non-Claude format never answers",
  shouldDefaultAllowClassifier("openai", classifierBody, "always") === false
);

// ── obfuscation keeps signed thinking turns ──────────────────────────────────
const signedTurn = () => ({
  messages: [
    { role: "user", content: [{ type: "text", text: "use opencode please" }] },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "plan", signature: "sig" },
        { type: "text", text: "opencode is fine" },
      ],
    },
    {
      role: "assistant",
      content: [
        { type: "redacted_thinking", data: "x" },
        { type: "text", text: "opencode again" },
      ],
    },
    { role: "user", content: "opencode" },
  ],
});
{
  const body = signedTurn();
  applyTransformPipeline(body as never, [{ kind: "obfuscate_words", words: ["opencode"] }]);
  const m = body.messages as Array<{ content: any }>;
  check(
    "pipeline: a user text block is obfuscated",
    m[0].content[0].text !== "use opencode please"
  );
  check(
    "pipeline: a turn with signed thinking stays byte for byte",
    m[1].content[1].text === "opencode is fine" && m[2].content[1].text === "opencode again"
  );
  check("pipeline: a string turn is obfuscated", m[3].content !== "opencode");
}
{
  const body = {
    messages: [{ role: "user", content: [null, { type: "text", text: "opencode" }] }],
  };
  let crashed = false;
  try {
    applyTransformPipeline(body as never, [{ kind: "obfuscate_words", words: ["opencode"] }]);
  } catch {
    crashed = true;
  }
  check("pipeline: a null content entry does not crash", !crashed);
}
{
  setSensitiveWords(["opencode"]);
  const body = signedTurn();
  obfuscateInBody(body as never);
  const m = body.messages as Array<{ content: any }>;
  check(
    "built-in obfuscation also keeps the signed turns",
    m[1].content[1].text === "opencode is fine" &&
      m[2].content[1].text === "opencode again" &&
      m[0].content[0].text !== "use opencode please"
  );
}

process.stdout.write(
  failed === 0 ? "PASS  all gateway fix checks\n" : `FAIL  ${failed} check(s)\n`
);
process.exit(failed === 0 ? 0 : 1);
