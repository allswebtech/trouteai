// Bedrock Converse: a client's cache_control markers become `cachePoint` blocks (system, user,
// assistant and tool turns), at most 4 per request with the latest kept, only for Claude and Nova
// models; other models get none. A Claude Code request through the translator keeps its markers
// up to the Bedrock body. Tool results with a cache point still merge into one user turn.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-bedrock-cachepoint.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};

const { openAIToBedrockConverse, bedrockCachePointSupport } =
  await import("../../open-sse/executors/bedrock.ts");
const { translateRequest } = await import("../../open-sse/translator/index.ts");
const policy = await import("../../open-sse/utils/cacheControlPolicy.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
type Block = Record<string, unknown>;
const points = (blocks: Block[] = []) => blocks.filter((b) => b.cachePoint).length;
const all = (p: { system?: Block[]; messages: Array<{ content: Block[] }> }) =>
  points(p.system) + p.messages.reduce((n, m) => n + points(m.content), 0);
const CC = { type: "ephemeral" };
const CLAUDE = "us.anthropic.claude-sonnet-4-5-20250929-v1:0";

const body = {
  messages: [
    { role: "system", content: [{ type: "text", text: "Long system prompt", cache_control: CC }] },
    {
      role: "user",
      content: [
        { type: "text", text: "Read a.ts" },
        { type: "text", text: "and b.ts", cache_control: { type: "ephemeral", ttl: "1h" } },
      ],
    },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "t1", type: "function", function: { name: "read", arguments: "{}" } },
        { id: "t2", type: "function", function: { name: "read", arguments: "{}" } },
      ],
    },
    { role: "tool", tool_call_id: "t1", content: "A" },
    { role: "tool", tool_call_id: "t2", content: [{ type: "text", text: "B", cache_control: CC }] },
    { role: "user", content: "next", cache_control: CC },
  ],
};
const out = openAIToBedrockConverse(CLAUDE, structuredClone(body));
check(
  "system marker becomes a cache point after the system block",
  out.system?.[0]?.text === "Long system prompt" && !!out.system?.[1]?.cachePoint,
  JSON.stringify(out.system)
);
const user1 = out.messages[0].content as Block[];
check(
  "a part marker goes right after its block, with its ttl",
  user1[1]?.text === "and b.ts" && (user1[2]?.cachePoint as Block)?.ttl === "1h",
  JSON.stringify(user1)
);
const toolTurn = out.messages.find((m) => (m.content as Block[]).some((b) => b.toolResult));
const toolBlocks = (toolTurn?.content ?? []) as Block[];
check(
  "tool results with a cache point still merge into one user turn",
  toolBlocks.filter((b) => b.toolResult).length === 2,
  JSON.stringify(toolBlocks.map((b) => Object.keys(b)[0]))
);
const lastToolResult = toolBlocks.findLastIndex((b) => b.toolResult);
check(
  "the tool marker sits after its tool result",
  lastToolResult >= 0 && !!toolBlocks[lastToolResult + 1]?.cachePoint,
  JSON.stringify(toolBlocks)
);
// Converse turns must alternate, so the user text after the tool results joins their turn.
check(
  "the tool results and the next user text form one user turn",
  out.messages.at(-1)?.content === toolTurn?.content && out.messages.at(-1)?.role === "user",
  JSON.stringify(out.messages.map((m) => m.role))
);
const last = out.messages.at(-1)?.content as Block[];
const nextText = last.findIndex((b) => b.text === "next");
check(
  "a message-level marker on string content gives a cache point",
  nextText > lastToolResult && !!last[nextText + 1]?.cachePoint,
  JSON.stringify(last)
);
check("four points in this request", all(out) === 4, String(all(out)));
check(
  "no cache_control field reaches the Converse body",
  !JSON.stringify(out).includes("cache_control")
);

// Limit: keep the latest 4.
const many = {
  messages: [
    { role: "system", content: [{ type: "text", text: "S", cache_control: CC }] },
    ...Array.from({ length: 6 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      content: [{ type: "text", text: `m${i}`, cache_control: CC }],
    })),
  ],
};
const limited = openAIToBedrockConverse(CLAUDE, many);
check("at most 4 cache points", all(limited) === 4, String(all(limited)));
check(
  "the earliest ones are dropped (system first)",
  points(limited.system) === 0 &&
    points(limited.messages[0].content as Block[]) === 0 &&
    points(limited.messages.at(-1)?.content as Block[]) === 1
);

// Model gating.
check(
  "Nova models get cache points",
  all(openAIToBedrockConverse("amazon.nova-pro-v1:0", structuredClone(body))) === 4
);
check(
  "other models get none",
  all(openAIToBedrockConverse("meta.llama3-70b-instruct-v1:0", structuredClone(body))) === 0
);

// Stray points: a marked tool call that has no result is dropped with its point.
const stray = openAIToBedrockConverse(CLAUDE, {
  messages: [
    { role: "user", content: "hi" },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "x9", name: "f", input: {}, cache_control: CC }],
    },
    { role: "user", content: "go on" },
  ],
});
const strayBlocks = stray.messages.flatMap((m) => m.content as Block[]);
check(
  "no cache point stands first or doubled",
  stray.messages.every(
    (m) =>
      !(m.content as Block[])[0]?.cachePoint &&
      !(m.content as Block[]).some((b, i, a) => b.cachePoint && a[i - 1]?.cachePoint)
  ),
  JSON.stringify(strayBlocks)
);
check(
  "no marker, no point",
  all(openAIToBedrockConverse(CLAUDE, { messages: [{ role: "user", content: "plain" }] })) === 0
);
check(
  "odd marker values give no point",
  all(
    openAIToBedrockConverse(CLAUDE, {
      messages: [{ role: "user", content: [{ type: "text", text: "x", cache_control: "yes" }] }],
    })
  ) === 0
);

// Through the policy and the translator: a Claude Code request keeps its markers to Bedrock.
check(
  "bedrock is a caching provider",
  policy.providerSupportsCaching("bedrock", "openai") === true
);
check(
  "bedrock takes OpenAI-format markers",
  policy.providerHonorsOpenAIFormatCacheControl("bedrock") === true
);
const claudeBody = {
  model: CLAUDE,
  max_tokens: 100,
  system: [{ type: "text", text: "You are Claude Code.", cache_control: CC }],
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "<context>" },
        { type: "text", text: "hello", cache_control: CC },
      ],
    },
  ],
};
const translated = translateRequest(
  "claude",
  "openai",
  CLAUDE,
  structuredClone(claudeBody),
  true,
  null,
  "bedrock",
  null,
  { preserveCacheControl: true }
) as Record<string, unknown>;
const viaTranslator = openAIToBedrockConverse(CLAUDE, translated);
check(
  "Claude request -> Bedrock keeps the markers as cache points",
  all(viaTranslator) >= 2,
  JSON.stringify(viaTranslator).slice(0, 300)
);
const stripped = translateRequest(
  "claude",
  "openai",
  CLAUDE,
  structuredClone(claudeBody),
  true,
  null,
  "bedrock",
  null,
  { preserveCacheControl: false }
) as Record<string, unknown>;
check(
  "without the preserve decision the markers are stripped as before",
  all(openAIToBedrockConverse(CLAUDE, stripped)) === 0
);

// Only the model families that take a cache point get one: older Claude models and other
// Nova ids answer a cachePoint block with a ValidationException.
const supported = [
  "anthropic.claude-3-5-haiku-20241022-v1:0",
  "us.anthropic.claude-3-7-sonnet-20250219-v1:0",
  "anthropic.claude-sonnet-4-20250514-v1:0",
  "anthropic.claude-opus-4-1-20250805-v1:0",
  "global.anthropic.claude-haiku-4-5-20251001-v1:0",
  "anthropic.claude-opus-5-5",
  "amazon.nova-micro-v1:0",
  "us.amazon.nova-lite-v1:0",
  "amazon.nova-pro-v1:0",
  "amazon.nova-premier-v1:0",
  "amazon.nova-2-lite-v1:0",
];
const unsupported = [
  "anthropic.claude-3-haiku-20240307-v1:0",
  "anthropic.claude-3-sonnet-20240229-v1:0",
  "anthropic.claude-3-opus-20240229-v1:0",
  "anthropic.claude-3-5-sonnet-20240620-v1:0",
  "anthropic.claude-3-5-sonnet-20241022-v2:0",
  "anthropic.claude-v2:1",
  "anthropic.claude-instant-v1",
  "amazon.nova-canvas-v1:0",
  "amazon.nova-reel-v1:0",
  "meta.llama3-70b-instruct-v1:0",
];
check(
  "cache points only for the families that take them",
  supported.every((m) => all(openAIToBedrockConverse(m, structuredClone(body))) > 0) &&
    unsupported.every((m) => all(openAIToBedrockConverse(m, structuredClone(body))) === 0),
  JSON.stringify({
    missing: supported.filter((m) => all(openAIToBedrockConverse(m, structuredClone(body))) === 0),
    wrong: unsupported.filter((m) => all(openAIToBedrockConverse(m, structuredClone(body))) > 0),
  })
);
// A one-hour marker keeps its ttl only on Claude 4.5 and later; elsewhere the point caches with
// the default five minutes (no ttl field) instead of failing the request.
const ttlOf = (model: string) => {
  const conv = openAIToBedrockConverse(model, structuredClone(body));
  const point = (conv.messages[0].content as Block[]).find((b) => b.cachePoint)
    ?.cachePoint as Block;
  return point ? (point.ttl ?? "none") : "no point";
};
check(
  "a 1h ttl only where the model takes it",
  ttlOf("us.anthropic.claude-sonnet-4-5-20250929-v1:0") === "1h" &&
    ttlOf("anthropic.claude-opus-5-5") === "1h" &&
    ttlOf("anthropic.claude-sonnet-4-20250514-v1:0") === "none" &&
    ttlOf("anthropic.claude-3-7-sonnet-20250219-v1:0") === "none" &&
    ttlOf("amazon.nova-pro-v1:0") === "none",
  JSON.stringify({
    s45: ttlOf("us.anthropic.claude-sonnet-4-5-20250929-v1:0"),
    o55: ttlOf("anthropic.claude-opus-5-5"),
    s4: ttlOf("anthropic.claude-sonnet-4-20250514-v1:0"),
    s37: ttlOf("anthropic.claude-3-7-sonnet-20250219-v1:0"),
    nova: ttlOf("amazon.nova-pro-v1:0"),
  })
);
check(
  "the support helper says the same",
  bedrockCachePointSupport("anthropic.claude-3-haiku-20240307-v1:0") === false &&
    (bedrockCachePointSupport("anthropic.claude-haiku-4-5-20251001-v1:0") as { ttl1h: boolean })
      ?.ttl1h === true &&
    (bedrockCachePointSupport("amazon.nova-lite-v1:0") as { ttl1h: boolean })?.ttl1h === false
);

process.stdout.write(
  failed === 0 ? "PASS  check-cache-bedrock-cachepoint\n" : `FAIL  ${failed} case(s)\n`
);
process.exit(failed === 0 ? 0 : 1);
