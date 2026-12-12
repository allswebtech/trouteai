// Request guards of the services folder that run before a request leaves the gateway, and the
// image token estimate of the compression stats. No network, no database. Run from the
// repository root:
//   sh tests/checks/run.sh check-services-claude-guards.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};

const {
  normalizeCacheControlTtlOrder,
  normalizeTrailingAssistantTurn,
  modelRefusesAssistantPrefill,
  modelRefusesSamplingParams,
  stripRefusedSamplingParams,
  modelTakesDisplayUpdates,
  normalizeThinkingDisplay,
  enforceThinkingTemperature,
} = await import("../../open-sse/services/claudeCodeConstraints.ts");
const { modelRejectsAdaptiveAndEffort } = await import(
  "../../open-sse/services/claudeHaikuConstraints.ts"
);
const { foldReasoningForOpenAIChat } = await import("../../open-sse/services/gpt5SamplingGuard.ts");
const { openAIVisionTokens } = await import("../../open-sse/services/compression/openaiImageTokens.ts");
const { estimateCompressionTokens } = await import("../../open-sse/services/compression/stats.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
}
type Rec = Record<string, unknown>;

// ── cache TTL order ─────────────────────────────────────────────────────────────────────────
{
  const body: Rec = {
    tools: [{ name: "a", cache_control: { type: "ephemeral" } }],
    system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "5m" } }],
    messages: [
      { role: "user", content: [{ type: "text", text: "u", cache_control: { type: "ephemeral", ttl: "1h" } }] },
      { role: "user", content: [{ type: "text", text: "v", cache_control: { type: "ephemeral" } }] },
    ],
  };
  normalizeCacheControlTtlOrder(body);
  const ttls = [
    ((body.tools as Rec[])[0].cache_control as Rec).ttl,
    ((body.system as Rec[])[0].cache_control as Rec).ttl,
    (((body.messages as Rec[])[0].content as Rec[])[0].cache_control as Rec).ttl,
    (((body.messages as Rec[])[1].content as Rec[])[0].cache_control as Rec).ttl,
  ];
  check(
    "ttl: every marker before a 1h marker is raised to 1h, a later one is left unset",
    ttls.join(",") === "1h,1h,1h,",
    ttls.join(",")
  );
  const empty: Rec = {};
  normalizeCacheControlTtlOrder(empty);
  check("ttl: a body without markers is unchanged", JSON.stringify(empty) === "{}");
}

// ── trailing assistant turn (prefill) ───────────────────────────────────────────────────────
{
  const user = { role: "user", content: "hi" };
  const trimmed = normalizeTrailingAssistantTurn(
    [user, { role: "assistant", content: [{ type: "text", text: "Sure,  " }] }],
    "claude-haiku-4-5"
  );
  check(
    "prefill: trailing whitespace is trimmed on a model that takes a prefill",
    ((trimmed[1].content as Rec[])[0].text as string) === "Sure,"
  );
  const dropped = normalizeTrailingAssistantTurn(
    [user, { role: "assistant", content: "Sure" }],
    "claude-opus-5-5"
  );
  check("prefill: a text-only prefill is dropped on a model that refuses it", dropped.length === 1);
  const toolTurn = [
    user,
    { role: "assistant", content: [{ type: "tool_use", id: "t", name: "x", input: {} }] },
  ];
  check(
    "prefill: an assistant turn with a tool call is left to the service",
    normalizeTrailingAssistantTurn(toolTurn, "claude-opus-5-5") === toolTurn
  );
  const blank = normalizeTrailingAssistantTurn(
    [user, { role: "assistant", content: [{ type: "text", text: "   " }] }],
    "claude-haiku-4-5"
  );
  check("prefill: an empty prefill is dropped on every model", blank.length === 1);
  check(
    "prefill: a lone assistant turn is never dropped (nothing would be left)",
    normalizeTrailingAssistantTurn([{ role: "assistant", content: "x" }], "claude-opus-5-5").length === 1
  );
  check("prefill: an empty history stays empty", normalizeTrailingAssistantTurn([], "x").length === 0);
  check(
    "prefill: the model table (4.5 takes one, 4.6 and 5.x refuse, unknown names take one)",
    !modelRefusesAssistantPrefill("claude-sonnet-4-5") &&
      modelRefusesAssistantPrefill("claude-sonnet-4-6") &&
      modelRefusesAssistantPrefill("anthropic/claude-fable-5") &&
      !modelRefusesAssistantPrefill("gpt-5") &&
      !modelRefusesAssistantPrefill(null)
  );
}

// ── sampling parameters ─────────────────────────────────────────────────────────────────────
{
  check(
    "sampling: refused on Opus 4.7+, Sonnet 5, Fable; taken on Opus 4.6 and Haiku 4.5",
    modelRefusesSamplingParams("claude-opus-4-7") &&
      modelRefusesSamplingParams("claude-sonnet-5") &&
      modelRefusesSamplingParams("claude-fable-5") &&
      !modelRefusesSamplingParams("claude-opus-4-6") &&
      !modelRefusesSamplingParams("claude-haiku-4-5-20251001")
  );
  const body: Rec = { temperature: 0.2, top_p: 0.9, top_k: 5, max_tokens: 10 };
  const removed = stripRefusedSamplingParams(body, "claude-opus-5-5");
  check(
    "sampling: all three are removed and reported, the rest stays",
    removed.join(",") === "temperature,top_p,top_k" && body.max_tokens === 10 && !("temperature" in body)
  );
  const kept: Rec = { temperature: 0.2 };
  check(
    "sampling: an older model keeps them",
    stripRefusedSamplingParams(kept, "claude-opus-4-6").length === 0 && kept.temperature === 0.2
  );
  const thinkingNoSampling: Rec = { thinking: { type: "adaptive" } };
  enforceThinkingTemperature(thinkingNoSampling);
  check(
    "sampling: thinking without a sampling value gets none added",
    !("temperature" in thinkingNoSampling)
  );
}

// ── thinking display ────────────────────────────────────────────────────────────────────────
{
  const beta = "foo, thinking-display-updates-2026-08-18";
  const a: Rec = { thinking: { type: "adaptive", display: "updates" } };
  normalizeThinkingDisplay(a, "claude-opus-5-5", beta);
  check("display: updates stays with the beta on a model that takes it", (a.thinking as Rec).display === "updates");
  const b: Rec = { thinking: { type: "adaptive", display: "updates" } };
  normalizeThinkingDisplay(b, "claude-opus-5-5", "foo");
  check("display: updates without the beta becomes summarized", (b.thinking as Rec).display === "summarized");
  const c: Rec = { thinking: { type: "adaptive", display: "loud" } };
  normalizeThinkingDisplay(c, "claude-haiku-4-5", beta);
  check("display: an unknown value becomes summarized", (c.thinking as Rec).display === "summarized");
  const d: Rec = { thinking: { type: "adaptive" } };
  normalizeThinkingDisplay(d, "claude-opus-5-5", beta);
  check("display: no display is left alone", !("display" in (d.thinking as Rec)));
  check(
    "display: model ids with a prefix, a dot or a date are recognised",
    modelTakesDisplayUpdates("anthropic/claude-opus-5.5") &&
      modelTakesDisplayUpdates("claude-fable-5-20260101") &&
      !modelTakesDisplayUpdates("claude-opus-4-7")
  );
}

// ── Haiku constraints with a provider prefix ────────────────────────────────────────────────
check(
  "haiku: a prefixed id is judged like the bare id",
  modelRejectsAdaptiveAndEffort("anthropic/claude-haiku-4-5") ===
    modelRejectsAdaptiveAndEffort("claude-haiku-4-5") &&
    modelRejectsAdaptiveAndEffort("claude-haiku-4-5") === true &&
    modelRejectsAdaptiveAndEffort("") === false
);

// ── reasoning folded for OpenAI Chat Completions ────────────────────────────────────────────
{
  const folded = foldReasoningForOpenAIChat({ reasoning: { effort: "high" } }, "openai", "openai") as Rec;
  check("fold: reasoning.effort moves to reasoning_effort", folded.reasoning_effort === "high" && !("reasoning" in folded));
  const empty = foldReasoningForOpenAIChat({ reasoning: { effort: "" } }, "openai", "openai") as Rec;
  check(
    "fold: an empty effort is dropped, never sent as an empty value",
    !("reasoning_effort" in empty) && !("reasoning" in empty)
  );
  const responses = { reasoning: { effort: "low" } };
  check(
    "fold: a Responses target is left alone",
    foldReasoningForOpenAIChat(responses, "openai", "openai-responses") === responses
  );
}

// ── OpenAI image tokens ─────────────────────────────────────────────────────────────────────
{
  check("vision: 1024×1024 is four tiles (765)", openAIVisionTokens("gpt-4o", 1024, 1024) === 765);
  check("vision: 512×512 is one tile (255)", openAIVisionTokens("gpt-4o", 512, 512) === 255);
  check(
    "vision: 2048×4096 is scaled to 768×1536, six tiles (1105)",
    openAIVisionTokens("gpt-4.1", 2048, 4096) === 1105
  );
  check("vision: GPT-4o mini bills its own rate", openAIVisionTokens("openai/gpt-4o-mini", 512, 512) === 8500);
  check(
    "vision: empty or broken sizes cost nothing",
    openAIVisionTokens("gpt-4o", 0, 10) === 0 &&
      openAIVisionTokens("gpt-4o", Number.NaN, 10) === 0 &&
      openAIVisionTokens("gpt-4o", -5, -5) === 0
  );
  check("vision: an extreme strip stays bounded", openAIVisionTokens("gpt-4o", 1_000_000, 1) === 765);

  // A PNG data URL of a given size (signature + IHDR are all the decoder reads).
  const png = (w: number, h: number) => {
    const b = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
    b.writeUInt32BE(13, 8);
    b.write("IHDR", 12, "ascii");
    b.writeUInt32BE(w, 16);
    b.writeUInt32BE(h, 20);
    return `data:image/png;base64,${b.toString("base64")}`;
  };
  const chat = (url: string) => ({
    model: "gpt-4o",
    messages: [{ role: "user", content: [{ type: "image_url", image_url: { url } }] }],
  });
  const withImage = estimateCompressionTokens(chat(png(1024, 1024)));
  const blank = estimateCompressionTokens(chat(""));
  check(
    "stats: an OpenAI Chat image part counts its tiles, not its base64",
    withImage - blank === 765,
    `with=${withImage} blank=${blank}`
  );
  const responses = {
    model: "gpt-4o",
    input: [{ role: "user", content: [{ type: "input_image", image_url: png(512, 512) }] }],
  };
  const responsesBlank = {
    model: "gpt-4o",
    input: [{ role: "user", content: [{ type: "input_image", image_url: "" }] }],
  };
  check(
    "stats: a Responses image part counts its tiles",
    estimateCompressionTokens(responses) - estimateCompressionTokens(responsesBlank) === 255
  );
  const broken = chat("data:image/png;base64,AAAA");
  const brokenTokens = estimateCompressionTokens(broken);
  check("stats: an undecodable image gets a bounded estimate", brokenTokens > 0 && brokenTokens < 5000);
}

if (failed) process.exitCode = 1;
