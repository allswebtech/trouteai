// Claude-format request fixes:
// - a tool call's arguments that are not a JSON object reach Claude as input {} (never a string
//   or array, which Claude refuses) (request/openai-to-claude.ts);
// - OpenAI image_url parts inside a role:"tool" message or a nested tool_result become Claude
//   image blocks (request/openai-to-claude/imageBlocks.ts);
// - output_config.effort "max" goes on as "max" for every target; the dispatch sanitizer fits it
//   to the provider (helpers/claudeRequestParts.ts, executors/base/reasoningEffort.ts);
// - a stray reasoning_effort promoted for a Responses target keeps "max" for a model that takes
//   it (translator/index.ts);
// - tool results are reconciled with the tool calls of the turn right before them
//   (helpers/claudeHelper.ts fixToolUseOrdering).
// No network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-claude-request-fixes.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { openaiToClaudeRequest } =
  await import("../../open-sse/translator/request/openai-to-claude.ts");
const { normalizeToolResultImages, urlToClaudeImageBlock } =
  await import("../../open-sse/translator/request/openai-to-claude/imageBlocks.ts");
const { claudeToOpenAIRequest } =
  await import("../../open-sse/translator/request/claude-to-openai.ts");
const { sanitizeReasoningEffortForProvider } =
  await import("../../open-sse/executors/base/reasoningEffort.ts");
const { fixToolUseOrdering } = await import("../../open-sse/translator/helpers/claudeHelper.ts");
const { initTranslators, translateRequest } = await import("../../open-sse/translator/index.ts");
initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const json = (v: unknown) => JSON.stringify(v);
const clone = <T,>(v: T): T => structuredClone(v);

// ── tool_use input is always an object ──────────────────────────────────────
const toClaude = (body: Record<string, unknown>) =>
  openaiToClaudeRequest("claude-sonnet-4-6", { max_tokens: 1000, ...body }, false, {
    _provider: "anthropic",
  }) as any;
const inputFor = (args: unknown) => {
  const out = toClaude({
    messages: [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "t", arguments: args } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "ok" },
    ],
  });
  const assistant = out.messages.find((m: any) => m.role === "assistant");
  return assistant?.content?.find((b: any) => b.type === "tool_use")?.input;
};
for (const [label, args] of [
  ["empty string", ""],
  ["null text", "null"],
  ["missing", undefined],
  ["array text", "[]"],
  ["number text", "5"],
  ["boolean text", "true"],
  ["string text", '"text"'],
  ["broken JSON", '{"a":'],
  ["null value", null],
  ["array value", [1, 2]],
] as const) {
  const input = inputFor(args);
  check(`arguments as ${label} give input {}`, json(input) === "{}", json(input));
}
check("an object JSON text is parsed", json(inputFor('{"a":1}')) === '{"a":1}');
check("an object value is kept", json(inputFor({ b: 2 })) === '{"b":2}');
check(
  "an object encoded twice is decoded",
  json(inputFor(JSON.stringify(JSON.stringify({ c: 3 })))) === '{"c":3}'
);

// ── images inside tool results ───────────────────────────────────────────────
const toolTurn = (toolContent: unknown) =>
  toClaude({
    messages: [
      { role: "user", content: "look" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_i", type: "function", function: { name: "shot", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "call_i", content: toolContent },
    ],
  });
const resultOf = (out: any) =>
  out.messages
    .flatMap((m: any) => (Array.isArray(m.content) ? m.content : []))
    .find((b: any) => b.type === "tool_result");
{
  const result = resultOf(
    toolTurn([
      { type: "text", text: "here" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA\nBBBB" } },
      { type: "image_url", image_url: "https://example.com/a.png" },
    ])
  );
  const blocks = result?.content ?? [];
  check(
    "role:tool data image becomes a base64 image block without line breaks",
    blocks[1]?.type === "image" &&
      blocks[1].source?.type === "base64" &&
      blocks[1].source.media_type === "image/png" &&
      blocks[1].source.data === "AAAABBBB",
    json(blocks[1])
  );
  check(
    "role:tool https image (string form) becomes a url image block",
    blocks[2]?.type === "image" && blocks[2].source?.url === "https://example.com/a.png",
    json(blocks[2])
  );
  check("the text part stays", blocks[0]?.text === "here");
  check("no image_url block is left", !json(result).includes("image_url"));
}
{
  const result = resultOf(
    toolTurn([
      { type: "text", text: "x" },
      { type: "image_url", image_url: { url: "" } },
      { type: "image_url" },
      { type: "image_url", image_url: { url: "data:image/png;base64," } },
    ])
  );
  check(
    "image parts with no usable url are dropped",
    json(result?.content) === json([{ type: "text", text: "x" }]),
    json(result?.content)
  );
}
{
  const result = resultOf(
    toolTurn([
      {
        type: "image_url",
        image_url: { url: "https://example.com/b.png" },
        cache_control: { type: "ephemeral" },
      },
    ])
  );
  check(
    "a cache marker on the replaced part moves onto the tool_result",
    result?.cache_control?.type === "ephemeral" && result.content[0].cache_control === undefined,
    json(result)
  );
}
{
  const out = toClaude({
    messages: [
      { role: "user", content: "look" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_n", type: "function", function: { name: "shot", arguments: "{}" } },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_n",
            content: [{ type: "image", image: "data:image/jpeg;base64,/9j/" }],
          },
        ],
      },
    ],
  });
  const result = resultOf(out);
  check(
    "a nested tool_result AI SDK image becomes a Claude image block",
    result?.content?.[0]?.type === "image" &&
      result.content[0].source?.media_type === "image/jpeg" &&
      result.content[0].source.data === "/9j/",
    json(result?.content)
  );
}
{
  const textOnly = [{ type: "text", text: "a" }];
  check(
    "text-only content is returned without a copy",
    normalizeToolResultImages(textOnly) === textOnly
  );
  check("a string result is unchanged", normalizeToolResultImages("plain") === "plain");
  const claudeImage = [{ type: "image", source: { type: "url", url: "https://x/y.png" } }];
  check(
    "a Claude image block is unchanged",
    normalizeToolResultImages(claudeImage) === claudeImage
  );
  check(
    "a data URL with parameters in the media type is refused",
    urlToClaudeImageBlock("data:image/png;charset=x;base64,AAAA") === null
  );
  const big = "data:image/png;base64," + "A".repeat(8_000_000);
  const t0 = performance.now();
  const block = urlToClaudeImageBlock(big) as any;
  const ms = performance.now() - t0;
  check(
    "an 8 MB data URL is split quickly",
    block?.source?.data?.length === 8_000_000 && ms < 300,
    `${ms.toFixed(1)} ms`
  );
}

// ── effort "max" ─────────────────────────────────────────────────────────────
const effortOf = (body: Record<string, unknown>, credentials: unknown = null) =>
  (
    claudeToOpenAIRequest(
      "m",
      { max_tokens: 100, messages: [{ role: "user", content: "hi" }], ...body },
      false,
      credentials
    ) as any
  ).reasoning_effort;
check(
  'Claude -> OpenAI passes output_config.effort "max" on',
  effortOf({ output_config: { effort: "max" } }) === "max"
);
check("MAX in capitals is max", effortOf({ output_config: { effort: "MAX" } }) === "max");
check(
  "the Kiro step still keeps max",
  effortOf({ output_config: { effort: "max" } }, { _targetFormat: "kiro" }) === "max"
);
check(
  "thinking off gives none for Kiro and for other targets",
  effortOf({ thinking: { type: "disabled" } }, { _targetFormat: "kiro" }) === "none" &&
    effortOf({ thinking: { type: "disabled" } }) === "none"
);
check(
  "a huge thinking budget is still xhigh",
  effortOf({ thinking: { type: "enabled", budget_tokens: 200000 } }) === "xhigh"
);
check("high stays high", effortOf({ output_config: { effort: "high" } }) === "high");
const sanitized = (provider: string, model: string) =>
  (sanitizeReasoningEffortForProvider({ reasoning_effort: "max" }, provider, model) as any)
    .reasoning_effort;
check("dispatch: OpenAI gets xhigh for max", sanitized("openai", "gpt-5.5") === "xhigh");
check("dispatch: Ollama Cloud keeps max", sanitized("ollama-cloud", "glm-5.2") === "max");
check(
  "dispatch: Kimi K3 keeps max (an xhigh from the translator ended as high)",
  sanitized("moonshot", "kimi-k3") === "max",
  String(sanitized("moonshot", "kimi-k3"))
);
check(
  "dispatch: a model with neither max nor xhigh gets high",
  sanitized("claude", "claude-opus-4-5-20251101") === "high",
  String(sanitized("claude", "claude-opus-4-5-20251101"))
);

// ── stray reasoning_effort promoted with the model ───────────────────────────
const promoted = (model: string) =>
  (
    translateRequest(
      "openai-responses",
      "openai-responses",
      model,
      { model, input: "hi", reasoning_effort: "max" },
      false,
      null,
      "codex"
    ) as any
  ).reasoning;
check(
  "GPT-5.6 Sol keeps max when the stray effort is promoted",
  promoted("gpt-5.6-sol")?.effort === "max",
  json(promoted("gpt-5.6-sol"))
);
check(
  "another model still gets xhigh",
  promoted("gpt-5.5")?.effort === "xhigh",
  json(promoted("gpt-5.5"))
);

// ── tool results reconciled with the previous turn ───────────────────────────
const callTurn = (...ids: string[]) => ({
  role: "assistant",
  content: ids.map((id) => ({ type: "tool_use", id, name: "t", input: {} })),
});
const resultBlock = (id: string, content: unknown = "out", extra = {}) => ({
  type: "tool_result",
  tool_use_id: id,
  content,
  ...extra,
});
{
  const valid = [
    { role: "user", content: [{ type: "text", text: "go" }] },
    callTurn("a", "b"),
    { role: "user", content: [resultBlock("b"), resultBlock("a"), { type: "text", text: "next" }] },
  ];
  const out = fixToolUseOrdering(clone(valid) as any);
  check("a valid turn is left exactly as sent", json(out) === json(valid), json(out[2]));
}
{
  const out = fixToolUseOrdering([
    { role: "user", content: [{ type: "text", text: "go" }] },
    callTurn("a", "b"),
    { role: "user", content: [resultBlock("a"), resultBlock("ghost", "old output")] },
  ] as any);
  const blocks = out[2].content as any[];
  check(
    "an orphan result becomes user text after the paired ones",
    blocks[0].tool_use_id === "a" &&
      blocks[1].type === "tool_result" &&
      blocks[1].tool_use_id === "b" &&
      blocks[1].content === "" &&
      blocks[2].type === "text" &&
      blocks[2].text.includes("ghost") &&
      blocks[2].text.endsWith("old output"),
    json(blocks)
  );
}
{
  const out = fixToolUseOrdering([
    { role: "user", content: [{ type: "text", text: "go" }] },
    callTurn("a"),
    { role: "user", content: [resultBlock("a", "first"), resultBlock("a", "second")] },
  ] as any);
  const blocks = out[2].content as any[];
  check(
    "a repeated result keeps the first and turns the second into text",
    blocks.length === 2 &&
      blocks[0].content === "first" &&
      blocks[1].type === "text" &&
      blocks[1].text.endsWith("second"),
    json(blocks)
  );
}
{
  const out = fixToolUseOrdering([
    { role: "user", content: [{ type: "text", text: "go" }] },
    callTurn("old"),
    { role: "user", content: [resultBlock("old")] },
    { role: "assistant", content: [{ type: "text", text: "done" }] },
    {
      role: "user",
      content: [
        resultBlock("old", [
          { type: "text", text: "late" },
          { type: "image", source: { type: "url", url: "https://x/y.png" } },
          { type: "tool_reference", tool_name: "x" },
        ]),
      ],
    },
  ] as any);
  const blocks = out[4].content as any[];
  check(
    "a result for a call two turns back becomes text with its images",
    blocks.every((b) => b.type !== "tool_result") &&
      blocks[0].type === "text" &&
      blocks[1].text === "late" &&
      blocks[2].type === "image" &&
      blocks.length === 3,
    json(blocks)
  );
}
{
  const out = fixToolUseOrdering([
    { role: "user", content: [{ type: "text", text: "go" }] },
    callTurn("a"),
    { role: "user", content: [{ type: "text", text: "wait" }, resultBlock("a")] },
  ] as any);
  const blocks = out[2].content as any[];
  check(
    "a result after text moves in front of it",
    blocks[0].type === "tool_result" && blocks[1].text === "wait",
    json(blocks)
  );
}
{
  const out = fixToolUseOrdering([
    {
      role: "user",
      content: [resultBlock("lost", "x", { is_error: true, cache_control: { type: "ephemeral" } })],
    },
  ] as any);
  const blocks = out[0].content as any[];
  check(
    "a lone orphan result in a one-message history becomes text, marker kept",
    blocks.length === 1 &&
      blocks[0].type === "text" &&
      blocks[0].text.includes("failed") &&
      blocks[0].cache_control?.type === "ephemeral",
    json(blocks)
  );
}
{
  const out = fixToolUseOrdering([
    { role: "user", content: [{ type: "text", text: "go" }] },
    callTurn("a"),
  ] as any);
  check("a trailing tool_use turn is not touched", out.length === 2 && out[1].content.length === 1);
}
{
  // End to end through the translator, Claude to Claude.
  const out = translateRequest(
    "claude",
    "claude",
    "claude-sonnet-4-6",
    {
      model: "claude-sonnet-4-6",
      max_tokens: 100,
      messages: [
        { role: "user", content: "go" },
        callTurn("a", "b"),
        { role: "user", content: [resultBlock("a")] },
        { role: "user", content: [resultBlock("b"), resultBlock("b")] },
      ],
    },
    false,
    null,
    "anthropic"
  ) as any;
  const last = out.messages[out.messages.length - 1];
  const results = last.content.filter((b: any) => b.type === "tool_result");
  check(
    "end to end: one result per call, the extra one as text",
    results.length === 2 && last.content.some((b: any) => b.type === "text"),
    json(last.content)
  );
}
{
  const messages: any[] = [];
  for (let i = 0; i < 1000; i++) {
    messages.push({ role: "user", content: [resultBlock(`c${i - 1}`)] });
    messages.push(callTurn(`c${i}`));
  }
  messages.push({ role: "user", content: [resultBlock("c999")] });
  const t0 = performance.now();
  fixToolUseOrdering(messages);
  const ms = performance.now() - t0;
  check("2000 messages are reconciled quickly", ms < 100, `${ms.toFixed(1)} ms`);
}

process.stdout.write(
  failed === 0 ? "PASS  all Claude request fix checks\n" : `FAIL  ${failed} check(s)\n`
);
process.exit(failed === 0 ? 0 : 1);
