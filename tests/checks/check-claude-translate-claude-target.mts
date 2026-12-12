// OpenAI -> Claude request details (open-sse/translator/request/openai-to-claude.ts and helpers):
// - every tool_result carries a boolean is_error (false unless the caller set true);
// - a tool schema with anyOf / oneOf / allOf at its root is flattened into a plain object schema,
//   on the translator, the native Claude sanitizer and the Claude-Code-compatible builder;
// - the thinking budget is fitted to the routed provider's output cap, not only the model's.
// No network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-claude-target.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { openaiToClaudeRequest } =
  await import("../../open-sse/translator/request/openai-to-claude.ts");
const { fitThinkingToMaxTokens } =
  await import("../../open-sse/translator/request/openai-to-claude/thinkingBudget.ts");
const { normalizeClaudeToolInputSchema, sanitizeClaudeToolSchema } =
  await import("../../open-sse/translator/helpers/schemaCoercion.ts");
const { buildClaudeCodeCompatibleRequest } =
  await import("../../open-sse/services/claudeCodeCompatible.ts");
const { capMaxOutputTokens } = await import("../../src/lib/modelCapabilities.ts");
const { setModelCapabilityOverride, removeModelCapabilityOverride } =
  await import("../../src/lib/db/modelCapabilityOverrides.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const json = (v: unknown) => JSON.stringify(v);
const toClaude = (body: Record<string, unknown>, provider: string | null = "claude") =>
  openaiToClaudeRequest(
    "claude-sonnet-4-5",
    { max_tokens: 1000, ...body },
    false,
    provider ? { _provider: provider } : null
  ) as any;

// ── is_error on every tool_result ─────────────────────────────────────────────
const call = { id: "call_1", type: "function", function: { name: "read", arguments: "{}" } };
const toolResults = (req: any) =>
  req.messages.flatMap((m: any) =>
    Array.isArray(m.content) ? m.content.filter((b: any) => b.type === "tool_result") : []
  );
for (const [label, flag, want] of [
  ["absent", undefined, false],
  ["true", true, true],
  ["false", false, false],
  ["the string 'true'", "true", false],
  ["1", 1, false],
] as const) {
  const toolMsg: any = { role: "tool", tool_call_id: "call_1", content: "out" };
  if (flag !== undefined) toolMsg.is_error = flag;
  const blocks = toolResults(
    toClaude({
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: null, tool_calls: [call] },
        toolMsg,
      ],
    })
  );
  check(
    `tool message with is_error ${label} gives is_error ${want}`,
    blocks.length === 1 && blocks[0].is_error === want,
    json(blocks)
  );
  const partBlocks = toolResults(
    toClaude({
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: null, tool_calls: [call] },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "call_1",
              content: "out",
              ...(flag !== undefined ? { is_error: flag } : {}),
            },
          ],
        },
      ],
    })
  );
  check(
    `tool_result part with is_error ${label} gives is_error ${want}`,
    partBlocks.length === 1 && partBlocks[0].is_error === want,
    json(partBlocks)
  );
}

// ── root-level unions in tool schemas ─────────────────────────────────────────
{
  const schema = {
    anyOf: [
      { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      { type: "object", properties: { url: { type: "string" }, path: { type: "number" } } },
      { type: "string" },
    ],
    description: "read",
  };
  const out = normalizeClaudeToolInputSchema(schema) as any;
  check("anyOf root becomes type object", out.type === "object" && !("anyOf" in out));
  check(
    "anyOf branch properties are merged, first one wins",
    json(out.properties) === json({ path: { type: "string" }, url: { type: "string" } }),
    json(out.properties)
  );
  check("anyOf branch requirements are not promoted", !("required" in out), json(out.required));
  check("other root keys are kept", out.description === "read");
  check("the input is not changed", "anyOf" in schema && !("type" in schema));
}
{
  const out = normalizeClaudeToolInputSchema({
    required: ["a"],
    properties: { a: { type: "string" } },
    allOf: [
      { properties: { b: { type: "number" } }, required: ["b", "a", 7] },
      { type: ["object", "null"], properties: { c: {} }, required: ["c"] },
      { type: "array", properties: { d: {} }, required: ["d"] },
    ],
    oneOf: "broken",
  }) as any;
  check(
    "allOf merges properties and requirements, skips non-object branches",
    json(out.properties) === json({ a: { type: "string" }, b: { type: "number" }, c: {} }) &&
      json(out.required) === json(["a", "b", "c"]),
    json(out)
  );
  check("a malformed oneOf is dropped", !("oneOf" in out));
}
{
  const raw = JSON.parse(
    '{"oneOf":[{"type":"object","properties":{"__proto__":{"type":"string"},"x":{}}}]}'
  );
  const out = normalizeClaudeToolInputSchema(raw) as any;
  check(
    "a property named __proto__ stays an own property",
    Object.getPrototypeOf(out.properties) === Object.prototype &&
      Object.keys(out.properties).join(",") === "__proto__,x",
    Object.keys(out.properties).join(",")
  );
}
{
  const plain = { type: "object", properties: { a: {} } };
  check(
    "a schema without a root union is returned as is",
    normalizeClaudeToolInputSchema(plain) === plain
  );
  const nested = {
    type: "object",
    properties: { v: { anyOf: [{ type: "string" }, { type: "number" }] } },
  };
  check("a nested anyOf is kept", normalizeClaudeToolInputSchema(nested) === nested);
  for (const v of [null, "x", 3, [{ anyOf: [] }]]) {
    check(
      `a non-object schema ${json(v)} is returned as is`,
      normalizeClaudeToolInputSchema(v) === v
    );
  }
  const empty = normalizeClaudeToolInputSchema({ anyOf: [] }) as any;
  check(
    "an empty anyOf gives an empty object schema",
    json(empty) === json({ type: "object", properties: {} })
  );
}
{
  const tool = {
    type: "function",
    function: {
      name: "lookup",
      parameters: {
        oneOf: [
          { type: "object", properties: { id: { type: "string" } } },
          { type: "object", properties: { name: { type: "string" } } },
        ],
      },
    },
  };
  const req = toClaude({ messages: [{ role: "user", content: "hi" }], tools: [tool] });
  const schema = req.tools?.find((t: any) => t.name.toLowerCase().includes("lookup"))?.input_schema;
  check(
    "the OpenAI -> Claude translator flattens a root oneOf",
    schema?.type === "object" &&
      !("oneOf" in schema) &&
      "id" in schema.properties &&
      "name" in schema.properties,
    json(schema)
  );
  const native = sanitizeClaudeToolSchema({
    anyOf: { 0: { type: "object", properties: { q: {} } } },
  }) as any;
  check(
    "the native Claude sanitizer flattens too (after repairing an index-keyed anyOf)",
    native?.type === "object" && !("anyOf" in native) && "q" in (native.properties ?? {}),
    json(native)
  );
  const cc = buildClaudeCodeCompatibleRequest({
    normalizedBody: { messages: [{ role: "user", content: "hi" }], tools: [tool] },
    model: "claude-sonnet-4-5",
  } as any) as any;
  const ccSchema = cc.tools?.[0]?.input_schema;
  check(
    "the Claude-Code-compatible builder flattens a root oneOf",
    ccSchema?.type === "object" && !("oneOf" in ccSchema) && "id" in ccSchema.properties,
    json(cc.tools)
  );
}

// ── thinking budget against the routed provider's cap ────────────────────────
const MODEL = "fixture-output-model-ct";
const PROVIDER = "fixture-provider-ct";
const thinking = { type: "enabled", budget_tokens: 48000 };
check("fixture has no model cap", capMaxOutputTokens(MODEL) === null);
{
  const r = fitThinkingToMaxTokens(MODEL, 32000, thinking, PROVIDER);
  check(
    "no cap anywhere: the provider argument changes nothing",
    r.maxTokens === 80000 && (r.thinking as any)?.budget_tokens === 48000,
    json(r)
  );
}
{
  const target = `${PROVIDER}/${MODEL}`;
  const ok = setModelCapabilityOverride(target, "max_output_tokens", 65536);
  try {
    const r = fitThinkingToMaxTokens(MODEL, 32000, thinking, PROVIDER);
    check(
      "a provider-scoped override bounds max_tokens and the budget",
      ok && r.maxTokens === 65536 && (r.thinking as any)?.budget_tokens === 33536,
      json(r)
    );
    const noProvider = fitThinkingToMaxTokens(MODEL, 32000, thinking);
    check(
      "without the provider the override is not seen",
      noProvider.maxTokens === 80000,
      json(noProvider)
    );
  } finally {
    removeModelCapabilityOverride(target, "max_output_tokens");
  }
}
{
  // "openai" has a fixed API ceiling of 16384 that the request handler applies after translation.
  const r = fitThinkingToMaxTokens(
    MODEL,
    4000,
    { type: "enabled", budget_tokens: 32000 },
    "openai"
  );
  check(
    "the provider API ceiling bounds the result so budget stays below max_tokens",
    r.maxTokens === 16384 && (r.thinking as any)?.budget_tokens === 12384,
    json(r)
  );
  const proto = fitThinkingToMaxTokens(MODEL, 4000, thinking, "constructor");
  check(
    "a provider id like 'constructor' is not read from the prototype",
    proto.maxTokens === 52000,
    json(proto)
  );
}
{
  const req = openaiToClaudeRequest(
    MODEL,
    { max_tokens: 4000, reasoning_effort: "high", messages: [{ role: "user", content: "hi" }] },
    false,
    { _provider: "openai" }
  ) as any;
  check(
    "the translator passes the routed provider to the fit",
    req.max_tokens <= 16384 && (!req.thinking || req.thinking.budget_tokens < req.max_tokens),
    json({ max_tokens: req.max_tokens, thinking: req.thinking })
  );
}

// ── a Claude tool_use without an id gets the same id on every request ────────
{
  const { ensureToolCallIds } = await import("../../open-sse/translator/helpers/toolCallHelper.ts");
  const body = () => ({
    messages: [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: [
          { type: "tool_use", name: "Read", input: {} },
          { type: "tool_use", id: "toolu_k", name: "Grep", input: {} },
          { type: "tool_use", id: "  ", name: "Bash", input: {} },
        ],
      },
      { role: "user", content: [{ type: "tool_result", content: "a" }] },
    ],
  });
  const ids = (b: any) => b.messages[1].content.map((block: any) => block.id);
  const first = ids(ensureToolCallIds(body()));
  const second = ids(ensureToolCallIds(body()));
  check(
    "minted ids are the same on every request",
    json(first) === json(second),
    json([first, second])
  );
  check(
    "a client id is kept, missing and blank ones get distinct ids",
    first[1] === "toolu_k" &&
      first[0] !== first[2] &&
      first.every((id: unknown) => typeof id === "string" && id.trim()),
    json(first)
  );
  const linked = ensureToolCallIds(body()) as any;
  check(
    "the id-less result takes the minted id",
    linked.messages[2].content[0].tool_use_id === first[0],
    json(linked.messages[2].content[0])
  );
}

process.stdout.write(
  failed === 0 ? "PASS  all Claude-target checks\n" : `FAIL  ${failed} check(s)\n`
);
process.exit(failed === 0 ? 0 : 1);
