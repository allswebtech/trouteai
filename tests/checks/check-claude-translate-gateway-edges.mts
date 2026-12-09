// Gateway edges around translation:
// - adaptive thinking leaves an effort the client chose as sent, and keeps the configured
//   effort when the multiplier did not raise the budget
//   (services/thinkingBudget.ts);
// - Claude stop reasons on an OpenAI-format answer get their OpenAI names (utils/finishReason.ts);
// - the web search fallback tool has the shape of the body it is put into and survives every
//   route (services/webSearchFallback.ts);
// - a messages entry that is not an object is a clear 400 (src/sse/handlers/chat.ts);
// - an anthropic-compatible-* upstream gets the client's allowlisted betas
//   (executors/default.ts, config/anthropicHeaders.ts).
// No network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-gateway-edges.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { applyThinkingBudget, ThinkingMode } =
  await import("../../open-sse/services/thinkingBudget.ts");
const { normalizeOpenAICompatibleFinishReason, isAbortFinishReason } =
  await import("../../open-sse/utils/finishReason.ts");
const { prepareWebSearchFallbackBody } =
  await import("../../open-sse/services/webSearchFallback.ts");
const { initTranslators, translateRequest } = await import("../../open-sse/translator/index.ts");
const { applyClientAnthropicBeta } = await import("../../open-sse/config/anthropicHeaders.ts");
const { DefaultExecutor } = await import("../../open-sse/executors/default.ts");
initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const json = (v: unknown) => JSON.stringify(v);

// ── adaptive thinking effort ─────────────────────────────────────────────────
// A Responses-style body that asks for reasoning without choosing an effort: adaptive sets one.
const adaptive = (effortLevel: string, extra: Record<string, unknown> = {}) =>
  applyThinkingBudget(
    {
      model: "gpt-5.5",
      reasoning: { summary: "auto" },
      messages: [{ role: "user", content: "hi" }],
      ...extra,
    },
    { mode: ThinkingMode.ADAPTIVE, effortLevel }
  ) as any;
check(
  "adaptive high on a simple request stays high",
  adaptive("high").reasoning_effort === "high",
  adaptive("high").reasoning_effort
);
check("adaptive low stays low", adaptive("low").reasoning_effort === "low");
check("adaptive medium stays medium", adaptive("medium").reasoning_effort === "medium");
check("adaptive xhigh is xhigh", adaptive("xhigh").reasoning_effort === "xhigh");
check("adaptive max is xhigh, never the literal max", adaptive("max").reasoning_effort === "xhigh");
{
  const busy = {
    messages: Array.from({ length: 12 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      content: "x",
    })),
    tools: Array.from({ length: 5 }, (_, i) => ({ type: "function", function: { name: `t${i}` } })),
  };
  const r = adaptive("medium", busy);
  check(
    "adaptive medium on a busy request is raised",
    r.reasoning_effort !== "medium",
    r.reasoning_effort
  );
  const p = adaptive("constructor", busy);
  check(
    "an effort name like 'constructor' is not read from the prototype",
    p.reasoning_effort !== "constructor",
    p.reasoning_effort
  );
}
{
  const r = applyThinkingBudget(
    { model: "gpt-5.5", messages: [{ role: "user", content: "hi" }] },
    { mode: ThinkingMode.ADAPTIVE, effortLevel: "high" }
  ) as any;
  check(
    "adaptive adds no reasoning_effort to a body without one",
    r.reasoning_effort === undefined,
    json(r.reasoning_effort)
  );
}

{
  // An effort the client chose is kept as sent, even on a request adaptive would raise.
  const busy = {
    model: "gpt-5.5",
    messages: Array.from({ length: 12 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      content: "x",
    })),
    tools: Array.from({ length: 5 }, (_, i) => ({ type: "function", function: { name: `t${i}` } })),
  };
  const run = (extra: Record<string, unknown>) =>
    applyThinkingBudget(
      { ...busy, ...extra },
      { mode: ThinkingMode.ADAPTIVE, effortLevel: "high" }
    ) as any;
  const chat = run({ reasoning_effort: "low" });
  check(
    "adaptive keeps an explicit reasoning_effort",
    chat.reasoning_effort === "low",
    chat.reasoning_effort
  );
  const responses = run({ reasoning: { effort: "low" } });
  check(
    "adaptive keeps an explicit Responses reasoning.effort and adds no reasoning_effort",
    responses.reasoning?.effort === "low" && responses.reasoning_effort === undefined,
    json(responses)
  );
  const claude = run({
    model: "claude-sonnet-5",
    output_config: { effort: "low" },
    thinking: { type: "adaptive" },
  });
  check(
    "adaptive keeps a Claude output_config.effort and its thinking block",
    claude.output_config?.effort === "low" && claude.thinking?.type === "adaptive",
    json({ output_config: claude.output_config, thinking: claude.thinking })
  );
  const level = run({ model: "gemini-3-pro", thinkingLevel: "low" });
  const levelPlain = applyThinkingBudget(
    { ...busy, model: "gemini-3-pro", thinkingLevel: "low" },
    { mode: ThinkingMode.PASSTHROUGH }
  ) as any;
  check(
    "adaptive keeps a known thinking level's own budget",
    json(level.thinking) === json(levelPlain.thinking),
    json({ adaptive: level.thinking, passthrough: levelPlain.thinking })
  );
  const gemini = run({
    model: "gemini-3-pro",
    generationConfig: { thinkingConfig: { thinkingLevel: "LOW" } },
  });
  check(
    "adaptive keeps a Gemini thinkingConfig.thinkingLevel",
    gemini.generationConfig?.thinking_config === undefined,
    json(gemini.generationConfig)
  );
  const unknownLevel = run({ thinkingLevel: "bogus", reasoning: { summary: "auto" } });
  const emptyEffort = run({ reasoning_effort: "" });
  const protoLevel = run({ thinkingLevel: "constructor", reasoning: { summary: "auto" } });
  check(
    "an unknown level, an empty effort or a prototype name is not an explicit choice",
    unknownLevel.reasoning_effort !== undefined &&
      emptyEffort.reasoning_effort !== "" &&
      protoLevel.reasoning_effort !== undefined,
    json([unknownLevel.reasoning_effort, emptyEffort.reasoning_effort, protoLevel.reasoning_effort])
  );
}

// ── Claude stop reasons on OpenAI answers ────────────────────────────────────
for (const [raw, want] of [
  ["end_turn", "stop"],
  ["STOP_SEQUENCE", "stop"],
  ["pause_turn", "stop"],
  ["refusal", "content_filter"],
  ["tool_use", "tool_calls"],
  ["model_context_window_exceeded", "length"],
  ["max_tokens", "length"],
  ["stop", "stop"],
  ["tool_calls", "tool_calls"],
  ["SAFETY", "content_filter"],
  ["constructor", "constructor"],
  ["something_else", "something_else"],
] as const) {
  check(
    `finish reason ${raw} -> ${want}`,
    normalizeOpenAICompatibleFinishReason(raw) === want,
    String(normalizeOpenAICompatibleFinishReason(raw))
  );
}
check(
  "an abort reason stays raw",
  normalizeOpenAICompatibleFinishReason("MALFORMED_FUNCTION_CALL") === "malformed_function_call" &&
    isAbortFinishReason("malformed_function_call")
);
check("a non-string is returned as is", normalizeOpenAICompatibleFinishReason(null) === null);

// ── web search fallback tool shape ───────────────────────────────────────────
const bodies: Record<string, () => any> = {
  claude: () => ({
    model: "m",
    max_tokens: 10,
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "web_search" }],
  }),
  openai: () => ({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "web_search" }],
  }),
  "openai-responses": () => ({ model: "m", input: "hi", tools: [{ type: "web_search" }] }),
};
for (const src of Object.keys(bodies)) {
  for (const [tgt, provider] of [
    ["claude", "anthropic-compatible-x"],
    ["openai", "groq"],
    ["openai-responses", "codex"],
  ] as const) {
    const { body, fallback } = prepareWebSearchFallbackBody(bodies[src](), {
      provider,
      sourceFormat: src,
      targetFormat: tgt,
      nativeCodexPassthrough: false,
    });
    if (src === "claude" && tgt === "claude") {
      check("Claude -> Claude runs search natively (no fallback)", fallback.enabled === false);
      continue;
    }
    const out: any = translateRequest(src, tgt, "m", structuredClone(body), false, null, provider);
    const text = json(out.tools ?? null);
    check(
      `${src} -> ${tgt}: the fallback tool arrives with its query parameter`,
      fallback.enabled && text.includes("trouteai_web_search") && text.includes('"query"'),
      text.slice(0, 160)
    );
  }
}
{
  const { body } = prepareWebSearchFallbackBody(bodies.claude(), {
    provider: "minimax",
    sourceFormat: "claude",
    targetFormat: "claude",
    nativeCodexPassthrough: false,
  });
  const tool = (body.tools as any[]).find((t) => t.name === "trouteai_web_search");
  check(
    "a Claude body (minimax, no server tools) gets a flat Anthropic tool",
    !!tool && !!tool.input_schema && !("function" in tool) && !("type" in tool),
    json(body.tools)
  );
}

// ── non-object messages entries ──────────────────────────────────────────────
{
  const { handleChat } = await import("../../src/sse/handlers/chat.ts");
  for (const [label, entry] of [
    ["null", null],
    ["a string", "hi"],
    ["a number", 3],
    ["an array", [{ role: "user", content: "hi" }]],
  ] as const) {
    const request = new Request("http://localhost:1/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "x/y", messages: [{ role: "user", content: "hi" }, entry] }),
    });
    let status = 0;
    let text = "";
    try {
      const res: Response = await handleChat(request);
      status = res.status;
      text = await res.text();
    } catch (e) {
      text = String(e);
    }
    check(
      `a messages entry that is ${label} is a 400 "Expected array of objects"`,
      status === 400 && text.includes("Expected array of objects"),
      `${status} ${text.slice(0, 120)}`
    );
  }
}

// ── client betas for anthropic-compatible upstreams ─────────────────────────
{
  const h1: Record<string, string> = {};
  applyClientAnthropicBeta(h1, "dangerous-tool-use-2026-09-03,made-up-beta-2099", {
    seedWhenAbsent: true,
  });
  check(
    "seeded: only allowlisted betas are set",
    h1["anthropic-beta"] === "dangerous-tool-use-2026-09-03",
    json(h1)
  );
  const h2: Record<string, string> = {};
  applyClientAnthropicBeta(h2, "dangerous-tool-use-2026-09-03");
  check("not seeded and no header: nothing is set", !("anthropic-beta" in h2), json(h2));
  const h3: Record<string, string> = {};
  applyClientAnthropicBeta(h3, "made-up-beta-2099", { seedWhenAbsent: true });
  check("seeded with nothing allowlisted: no empty header", !("anthropic-beta" in h3), json(h3));
  const h4: Record<string, string> = { "Anthropic-Beta": "base-1" };
  applyClientAnthropicBeta(h4, "dangerous-tool-use-2026-09-03, base-1");
  check(
    "an existing header is merged once, in its own key",
    h4["Anthropic-Beta"] === "base-1,dangerous-tool-use-2026-09-03" && !("anthropic-beta" in h4),
    json(h4)
  );
  for (const v of [null, undefined, "", "  "]) {
    const h: Record<string, string> = {};
    applyClientAnthropicBeta(h, v as any, { seedWhenAbsent: true });
    check(`client beta ${json(v)} sets nothing`, Object.keys(h).length === 0);
  }
}
{
  const exec = new DefaultExecutor("anthropic-compatible-test");
  const headers = exec.buildHeaders(
    { apiKey: "sk-test", providerSpecificData: { baseUrl: "http://127.0.0.1:9/v1" } },
    true,
    { "anthropic-beta": "dangerous-tool-use-2026-09-03,made-up-beta-2099" },
    "claude-sonnet-4-5"
  ) as Record<string, string>;
  const beta = Object.entries(headers).find(([k]) => k.toLowerCase() === "anthropic-beta")?.[1];
  check(
    "an anthropic-compatible-* executor forwards the allowlisted client beta",
    typeof beta === "string" &&
      beta.includes("dangerous-tool-use-2026-09-03") &&
      !beta.includes("made-up"),
    String(beta)
  );
  const plain = new DefaultExecutor("groq").buildHeaders({ apiKey: "k" }, true, {
    "anthropic-beta": "dangerous-tool-use-2026-09-03",
  }) as Record<string, string>;
  check(
    "an OpenAI-format provider gets no anthropic-beta",
    !Object.keys(plain).some((k) => k.toLowerCase() === "anthropic-beta"),
    json(Object.keys(plain))
  );
}

process.stdout.write(
  failed === 0 ? "PASS  all gateway edge checks\n" : `FAIL  ${failed} check(s)\n`
);
process.exit(failed === 0 ? 0 : 1);
