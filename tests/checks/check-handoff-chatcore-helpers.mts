// chatCore request helpers:
// - a Claude tool whose `type` is null, "" or an explicit undefined becomes "custom";
// - Claude-format targets are not cut to the default 128-tool cap (a documented provider limit
//   still applies), other targets still are;
// - Mistral's Responses bodies get a prompt_cache_key from `instructions` and the leading
//   system/developer items, stable across turns; other Responses providers get none;
// - OpenAI's own Chat API gets `reasoning_effort` instead of the `reasoning` object it refuses;
// - the thinking-signature recovery gives up when it would leave an assistant turn empty;
// - a Claude effort-variant id gets the provider's alias on its base id;
// - foreign server_tool_use blocks and their results are dropped, Anthropic's own kept;
// - output_config.format is removed copy-on-write for third-party Claude hosts only;
// - the namespace identity map is read from its own key first, and a string alias map left next
//   to it stays on the body;
// - the reasoning of an answer without a tool call is kept only for targets whose replay reads it
//   back (DeepSeek, Xiaomi MiMo, Moonshot's own-reasoning models), with a micro-benchmark;
// - a custom OpenAI-compatible provider: a Responses request keeps the tools its translator
//   converts, drops nameless hosted tools, turns named ones into functions, and an unchanged
//   list is the same array.
// Fake data only; no network.
//   sh tests/checks/run.sh check-handoff-chatcore-helpers.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { defaultClaudeToolType } =
  await import("../../open-sse/handlers/chatCore/claudeToolDefaults.ts");
const { __test, prepareUpstreamBody } =
  await import("../../open-sse/handlers/chatCore/upstreamBody.ts");
const { stripHistoricalThinkingForSignatureRecovery } =
  await import("../../open-sse/handlers/chatCore/passthroughHelpers.ts");
const { applyClaudeEffortVariant } =
  await import("../../open-sse/handlers/chatCore/claudeEffortVariant.ts");
const { dropForeignServerToolUseBlocks } =
  await import("../../open-sse/handlers/chatCore/anthropicPassthroughHistory.ts");
const { stripOutputConfigFormatForCompat } =
  await import("../../open-sse/handlers/chatCore/outputConfigFormatStrip.ts");
const {
  extractRequestToolIdentityMap,
  extractRequestToolMetadata,
  resolveResponseToolNameMap,
  toToolNameAliasMap,
} = await import("../../open-sse/handlers/chatCore/requestToolIdentity.ts");
const { canReadBackPlainTurnReasoning, plainTurnReasoningHistory } =
  await import("../../open-sse/handlers/chatCore/reasoningReplayWrite.ts");
const { normalizeOpenAICompatibleTools } =
  await import("../../open-sse/handlers/chatCore/openAICompatibleTools.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

// ---- Claude tool type ------------------------------------------------------------------------
{
  const out = defaultClaudeToolType([
    { name: "a", type: null },
    { name: "b", type: "" },
    { name: "c", type: undefined },
    { name: "d" },
    { name: "e", type: "bash_20250124" },
  ]) as any[];
  check("tool type null -> custom", out[0].type === "custom");
  check('tool type "" -> custom', out[1].type === "custom");
  check("tool type undefined -> custom", out[2].type === "custom");
  check("tool type missing -> custom", out[3].type === "custom");
  check("built-in tool type kept", out[4].type === "bash_20250124");
  check("other fields kept", out[0].name === "a" && out[2].name === "c");
}

// ---- Tool cap for Claude-format targets ------------------------------------------------------
{
  const claudeTools = Array.from({ length: 200 }, (_, i) => ({
    name: `mcp_${i}`,
    input_schema: { type: "object" },
  }));
  const openaiTools = Array.from({ length: 200 }, (_, i) => ({
    type: "function",
    function: { name: `fn_${i}` },
  }));
  const claudeOut = __test.truncateToolList(
    { tools: claudeTools } as any,
    "minimax",
    false,
    FORMATS.CLAUDE
  );
  check(
    "Claude-format target keeps all 200 tools",
    (claudeOut.tools as any[]).length === 200,
    String((claudeOut.tools as any[]).length)
  );
  for (const provider of ["claude", "anthropic", "anthropic-compatible-x"]) {
    const out = __test.truncateToolList(
      { tools: claudeTools } as any,
      provider,
      false,
      FORMATS.CLAUDE
    );
    check(`${provider}: all 200 tools kept`, (out.tools as any[]).length === 200);
  }
  const openaiOut = __test.truncateToolList(
    { tools: openaiTools } as any,
    "openai",
    false,
    FORMATS.OPENAI
  );
  check(
    "OpenAI target still gets the default cap",
    (openaiOut.tools as any[]).length === 128,
    String((openaiOut.tools as any[]).length)
  );
  const noFormat = __test.truncateToolList({ tools: openaiTools } as any, "openai", false);
  check("no target format: the cap as before", (noFormat.tools as any[]).length === 128);

  const viaPrepare = await prepareUpstreamBody({
    translatedBody: { model: "m", tools: claudeTools, messages: [] },
    modelToCall: "m",
    provider: "minimax",
    targetFormat: FORMATS.CLAUDE,
    credentials: null,
  });
  check(
    "prepareUpstreamBody: Claude-format target keeps all tools",
    (viaPrepare.tools as any[]).length === 200
  );
}

// ---- Mistral Responses prompt_cache_key ------------------------------------------------------
{
  const responsesBody = (userText: string) => ({
    model: "mistral-large",
    instructions: "You are a careful assistant.",
    input: [
      { role: "developer", content: "Prefer short answers." },
      { role: "user", content: [{ type: "input_text", text: userText }] },
    ],
  });
  const prep = (provider: string, body: any, targetFormat = FORMATS.OPENAI_RESPONSES) =>
    prepareUpstreamBody({
      translatedBody: body,
      modelToCall: body.model,
      provider,
      targetFormat,
      credentials: null,
    });
  const a = await prep("mistral", responsesBody("first question"));
  const b = await prep("mistral", responsesBody("a different question"));
  check(
    "mistral Responses: a prompt_cache_key is set",
    typeof a.prompt_cache_key === "string" && (a.prompt_cache_key as string).length > 0,
    String(a.prompt_cache_key)
  );
  check(
    "mistral Responses: the key is the same when only the user turn changes",
    a.prompt_cache_key === b.prompt_cache_key
  );
  const c = await prep("mistral", { ...responsesBody("x"), instructions: "Other instructions." });
  check(
    "mistral Responses: other instructions give another key",
    c.prompt_cache_key !== a.prompt_cache_key
  );
  const onlyUser = await prep("mistral", {
    model: "mistral-large",
    input: [{ role: "user", content: "hi" }],
  });
  check("mistral Responses: no stable prefix, no key", onlyUser.prompt_cache_key === undefined);
  const own = await prep("mistral", { ...responsesBody("x"), prompt_cache_key: "client-key" });
  check("mistral Responses: the client's own key is kept", own.prompt_cache_key === "client-key");
  const openaiResponses = await prep("openai", responsesBody("x"));
  check("openai Responses: no key added", openaiResponses.prompt_cache_key === undefined);
  const chat = await prep(
    "mistral",
    {
      model: "mistral-large",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hi" },
      ],
    },
    FORMATS.OPENAI
  );
  check("mistral Chat: the key as before", typeof chat.prompt_cache_key === "string");
  const prefix = __test.responsesBodyPrefixMessages({
    instructions: "I",
    input: [
      { role: "system", content: [{ type: "input_text", text: "S" }] },
      { role: "user", content: "U" },
      { role: "system", content: "late" },
    ],
  } as any);
  check(
    "prefix: instructions, then leading system items only",
    prefix.length === 2 && prefix[0].content === "I" && prefix[1].content.includes('"S"'),
    JSON.stringify(prefix)
  );
}

// ---- reasoning object for OpenAI Chat --------------------------------------------------------
{
  // It lives where upstream keeps it (services/gpt5SamplingGuard.ts); the handler uses that one.
  const { foldReasoningForOpenAIChat: fold } =
    await import("../../open-sse/services/gpt5SamplingGuard.ts");
  check(
    "the handler uses the services fold for OpenAI Chat",
    __test.foldReasoningForOpenAIChat === fold
  );
  const body: any = { model: "o4", reasoning: { effort: "high" }, messages: [] };
  const out: any = fold(body, "openai", FORMATS.OPENAI);
  check(
    "openai Chat: reasoning.effort becomes reasoning_effort",
    out.reasoning_effort === "high" && !("reasoning" in out)
  );
  check("openai Chat: the input body is not changed", body.reasoning?.effort === "high");
  const both: any = fold(
    { reasoning_effort: "low", reasoning: { effort: "high" } } as any,
    "openai",
    FORMATS.OPENAI
  );
  check(
    "openai Chat: an explicit reasoning_effort wins",
    both.reasoning_effort === "low" && !("reasoning" in both)
  );
  const summaryOnly: any = fold(
    { reasoning: { summary: "auto" } } as any,
    "openai",
    FORMATS.OPENAI
  );
  check(
    "openai Chat: a reasoning object without effort is dropped, no effort invented",
    !("reasoning" in summaryOnly) && !("reasoning_effort" in summaryOnly)
  );
  const garbage: any = fold({ reasoning: "high" } as any, "openai", FORMATS.OPENAI);
  check("openai Chat: a non-object reasoning value is dropped", !("reasoning" in garbage));
  const none = { messages: [] } as any;
  check(
    "openai Chat: no reasoning field, same object",
    fold(none, "openai", FORMATS.OPENAI) === none
  );
  const other = { reasoning: { effort: "high" } } as any;
  check("openrouter Chat: left alone", fold(other, "openrouter", FORMATS.OPENAI) === other);
  check("openai Responses: left alone", fold(other, "openai", FORMATS.OPENAI_RESPONSES) === other);

  const viaPrepare = await prepareUpstreamBody({
    translatedBody: { model: "gpt-4.1", reasoning: { effort: "medium" }, messages: [] },
    modelToCall: "gpt-4.1",
    provider: "openai",
    targetFormat: FORMATS.OPENAI,
    credentials: null,
  });
  check(
    "prepareUpstreamBody: openai Chat sends reasoning_effort only",
    viaPrepare.reasoning_effort === "medium" && !("reasoning" in viaPrepare),
    JSON.stringify({ r: viaPrepare.reasoning, e: viaPrepare.reasoning_effort })
  );
}

// ---- Signature recovery keeps the error instead of an empty turn -----------------------------
{
  const thinking = { type: "thinking", thinking: "x", signature: "sig" };
  const emptyAfter = {
    messages: [
      { role: "user", content: "a" },
      { role: "assistant", content: [thinking] },
      { role: "user", content: "b" },
    ],
  };
  check(
    "recovery: a thinking-only historical turn keeps the body unchanged",
    stripHistoricalThinkingForSignatureRecovery(emptyAfter) === emptyAfter
  );
  const withText = {
    messages: [
      { role: "user", content: "a" },
      { role: "assistant", content: [thinking, { type: "text", text: "answer" }] },
      { role: "user", content: "b" },
    ],
  };
  const recovered: any = stripHistoricalThinkingForSignatureRecovery(withText);
  check(
    "recovery: a turn with text loses only its thinking",
    recovered !== withText &&
      recovered.messages[1].content.length === 1 &&
      recovered.messages[1].content[0].type === "text"
  );
  const mixed = {
    messages: [
      { role: "user", content: "a" },
      { role: "assistant", content: [thinking, { type: "text", text: "t" }] },
      { role: "user", content: "b" },
      { role: "assistant", content: [{ type: "redacted_thinking", data: "d" }] },
      { role: "user", content: "c" },
    ],
  };
  check(
    "recovery: one turn that would be empty is enough to keep the original error",
    stripHistoricalThinkingForSignatureRecovery(mixed) === mixed
  );
}

// ---- Claude effort variant: alias on the base id ---------------------------------------------
{
  const body: any = { model: "claude-sonnet-4-6-high", messages: [] };
  const kiro = applyClaudeEffortVariant({
    provider: "kiro",
    effectiveModel: "claude-sonnet-4-6-high",
    body,
    sourceFormat: FORMATS.OPENAI,
  });
  check(
    "kiro: the base id gets the provider's alias",
    kiro.effectiveModel === "claude-sonnet-4.6" && body.model === "claude-sonnet-4.6",
    kiro.effectiveModel
  );
  check("kiro: the effort is kept", body.reasoning_effort === "high");
  const plain = applyClaudeEffortVariant({
    provider: "claude",
    effectiveModel: "claude-opus-4-7-max",
    body: {},
    sourceFormat: FORMATS.OPENAI,
  });
  check("claude: a base id without alias stays", plain.effectiveModel === "claude-opus-4-7");
  const noSuffix = applyClaudeEffortVariant({
    provider: "anthropic",
    effectiveModel: "claude-sonnet-4-5",
    body: {},
    sourceFormat: FORMATS.OPENAI,
  });
  check(
    "no suffix: unchanged",
    noSuffix.effectiveModel === "claude-sonnet-4-5" && noSuffix.log === null
  );
}

// ---- Foreign server_tool_use blocks ----------------------------------------------------------
{
  const history = [
    { role: "user", content: "q" },
    {
      role: "assistant",
      content: [
        { type: "server_tool_use", id: "call_x", name: "analyze_image", input: {} },
        { type: "text", text: "kept" },
      ],
    },
    {
      role: "user",
      content: [
        { type: "web_fetch_tool_result", tool_use_id: "call_x", content: {} },
        { type: "text", text: "next" },
      ],
    },
    {
      role: "assistant",
      content: [{ type: "server_tool_use", id: "srvtoolu_01AbC_9", name: "web_search", input: {} }],
    },
    { role: "assistant", content: [{ type: "server_tool_use", id: "srvtoolu_a-b", input: {} }] },
    { role: "assistant", content: [{ type: "server_tool_use", input: {} }] },
    "not a message",
  ];
  const before = JSON.stringify(history);
  const out = dropForeignServerToolUseBlocks(history) as any[];
  const flat = JSON.stringify(out);
  check("foreign id dropped", !flat.includes('"call_x"'));
  check("the paired result dropped, the text next to it kept", flat.includes('"next"'));
  check("Anthropic's id kept", flat.includes("srvtoolu_01AbC_9"));
  check(
    "an id with a character outside Anthropic's pattern dropped",
    !flat.includes("srvtoolu_a-b")
  );
  check(
    "a server_tool_use without id dropped",
    out.filter((m) => m?.role === "assistant").length === 2
  );
  check("a non-message entry passes through", out.includes("not a message"));
  check("the input is not changed", JSON.stringify(history) === before);
  const clean = [{ role: "user", content: [{ type: "text", text: "x" }] }];
  check("nothing to drop: same array", dropForeignServerToolUseBlocks(clean) === clean);
  check("non-array: returned as is", dropForeignServerToolUseBlocks(null) === null);
}

// ---- output_config.format -------------------------------------------------------------------
{
  const oc = { format: { type: "json_schema" }, effort: "low" };
  const body: any = { output_config: oc };
  stripOutputConfigFormatForCompat(body, "glm");
  check(
    "third-party: format removed on a copy",
    body.output_config !== oc && body.output_config.format === undefined && oc.format !== undefined
  );
  for (const provider of ["claude", "anthropic"]) {
    const kept: any = { output_config: { format: { type: "json_schema" } } };
    stripOutputConfigFormatForCompat(kept, provider);
    check(`${provider}: format kept`, kept.output_config.format?.type === "json_schema");
  }
  const onlyFormat: any = { output_config: { format: {} } };
  stripOutputConfigFormatForCompat(onlyFormat, "minimax");
  check("an output_config left empty is removed", !("output_config" in onlyFormat));
  const noFormat: any = { output_config: { effort: "high" } };
  const same = noFormat.output_config;
  stripOutputConfigFormatForCompat(noFormat, "minimax");
  check("no format: the object is not replaced", noFormat.output_config === same);
}

// ---- Namespace identity map ------------------------------------------------------------------
{
  const identities = new Map([["ns__leaf", { namespace: "ns", name: "leaf" }]]);
  const aliases = new Map([["mcp_a_b", "mcp__a__b"]]);
  const both: any = { _toolNameMap: aliases };
  Object.defineProperty(both, "_namespaceToolIdentityMap", {
    value: identities,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  check("both: the identity map wins", extractRequestToolIdentityMap(both) === identities);
  check("both: the namespace key is removed", !("_namespaceToolIdentityMap" in both));
  check("both: the alias map stays for the response names", both._toolNameMap === aliases);

  const legacy: any = { _toolNameMap: identities };
  check(
    "legacy identities: read from _toolNameMap",
    extractRequestToolIdentityMap(legacy) === identities
  );
  check("legacy identities: removed", !("_toolNameMap" in legacy));

  const legacyAliases: any = { _toolNameMap: aliases };
  check(
    "only an alias map (no namespace key): taken and removed as before",
    extractRequestToolIdentityMap(legacyAliases) === aliases && !("_toolNameMap" in legacyAliases)
  );

  const objectsBoth: any = { _toolNameMap: identities, _namespaceToolIdentityMap: identities };
  extractRequestToolIdentityMap(objectsBoth);
  check("both, _toolNameMap with identities: both removed", !("_toolNameMap" in objectsBoth));
  check("empty body: null", extractRequestToolIdentityMap({}) === null);
  check("alias map check", toToolNameAliasMap(aliases)?.get("mcp_a_b") === "mcp__a__b");
  check("identity map is not an alias map", toToolNameAliasMap(identities) === null);

  // Both channels at once, as handleChatCore reads them.
  const onlyAliases: any = { _toolNameMap: aliases };
  const metaAliases = extractRequestToolMetadata(onlyAliases);
  check(
    "metadata, only a string _toolNameMap: the aliases come back for the answer",
    metaAliases.toolNameAliasMap?.get("mcp_a_b") === "mcp__a__b"
  );
  check("metadata, only aliases: the key is removed", !("_toolNameMap" in onlyAliases));
  const bothMeta: any = { _toolNameMap: aliases };
  Object.defineProperty(bothMeta, "_namespaceToolIdentityMap", {
    value: identities,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  const metaBoth = extractRequestToolMetadata(bothMeta);
  check(
    "metadata, both: identities and aliases kept apart",
    metaBoth.requestToolIdentityMap === identities &&
      metaBoth.toolNameAliasMap?.get("mcp_a_b") === "mcp__a__b"
  );
  check(
    "metadata, both: nothing left on the body",
    !("_toolNameMap" in bothMeta) && !("_namespaceToolIdentityMap" in bothMeta)
  );
  const legacyIdentities: any = { _toolNameMap: identities };
  const metaIdentities = extractRequestToolMetadata(legacyIdentities);
  check(
    "metadata, object identities on _toolNameMap: never taken as aliases",
    metaIdentities.requestToolIdentityMap === identities && metaIdentities.toolNameAliasMap === null
  );
  check(
    "metadata, empty body: both null",
    JSON.stringify(extractRequestToolMetadata({})) ===
      JSON.stringify({ requestToolIdentityMap: null, toolNameAliasMap: null })
  );
  const kiroNames = new Map([["short", "a-very-long-name"]]);
  const claudeNames = new Map([["proxy_x", "x"]]);
  check(
    "response map: a map written later on the body wins",
    resolveResponseToolNameMap(kiroNames, claudeNames, aliases) === kiroNames
  );
  check(
    "response map: an empty later map falls through to the Claude passthrough map",
    resolveResponseToolNameMap(new Map(), claudeNames, aliases) === claudeNames
  );
  check(
    "response map: a string identity channel is the last fallback",
    resolveResponseToolNameMap(undefined, null, aliases)?.get("mcp_a_b") === "mcp__a__b"
  );
  check(
    "response map: object identities are never aliases",
    resolveResponseToolNameMap(undefined, null, identities) === null
  );
  check(
    "response map: nothing at all is null",
    resolveResponseToolNameMap(null, null, null) === null
  );
}

// ---- Plain-turn reasoning is kept only where it is read back -------------------------------
{
  const readBack: Array<[string, string, boolean]> = [
    ["deepseek", "deepseek-v4-pro", true],
    ["deepseek", "deepseek-chat", true],
    ["openrouter", "deepseek/deepseek-v4-flash", true],
    ["xiaomi-mimo", "mimo-v2-pro", true],
    ["openrouter", "xiaomi/mimo-v2-flash", true],
    ["moonshot", "kimi-k3", true],
    ["kiro", "claude-sonnet-4.5", false],
    ["claude", "claude-sonnet-4-5", false],
    ["anthropic", "claude-opus-4-1", false],
    ["gemini", "gemini-2.5-pro", false],
    ["openai", "o4-mini", false],
    ["fireworks", "qwen3-235b-thinking", false],
    ["kimi-coding", "kimi-k3", false],
    ["kimi-coding-apikey", "deepseek-v4-pro", false],
    ["", "", false],
  ];
  for (const [provider, model, expected] of readBack) {
    check(
      `plain-turn reasoning ${provider || "(none)"} ${model || "(none)"}: ${expected ? "kept" : "not kept"}`,
      canReadBackPlainTurnReasoning(provider, model) === expected
    );
  }
  check(
    "provider case and spaces do not matter",
    canReadBackPlainTurnReasoning(" DeepSeek ", " X ") === true
  );
  check("odd inputs are false", canReadBackPlainTurnReasoning(null, undefined) === false);

  let calls = 0;
  const history = () => {
    calls++;
    return [{ role: "user", content: "q" }];
  };
  const toolTurn = { role: "assistant", tool_calls: [{ id: "call_1" }], reasoning_content: "r" };
  const plainTurn = { role: "assistant", content: "a", reasoning_content: "r" };
  check(
    "a tool-call answer needs no transcript",
    plainTurnReasoningHistory(toolTurn, "deepseek", "deepseek-v4-pro", history) === undefined &&
      calls === 0
  );
  check(
    "a plain answer for a non-replay target: no transcript, not even built",
    plainTurnReasoningHistory(plainTurn, "kiro", "claude-sonnet-4.5", history) === undefined &&
      calls === 0
  );
  check(
    "a plain answer for DeepSeek gets the transcript",
    plainTurnReasoningHistory(plainTurn, "deepseek", "deepseek-v4-pro", history)?.length === 1 &&
      calls === 1
  );
  check(
    "an empty tool_calls array counts as a plain answer",
    Array.isArray(
      plainTurnReasoningHistory(
        { ...plainTurn, tool_calls: [] },
        "deepseek",
        "deepseek-v4-pro",
        history
      )
    )
  );
  check(
    "a missing message is a plain answer (the cache writes nothing for it)",
    plainTurnReasoningHistory(null, "kiro", "claude-sonnet-4.5", history) === undefined
  );

  const rounds = 200_000;
  const t0 = performance.now();
  let hits = 0;
  for (let i = 0; i < rounds; i++) {
    if (canReadBackPlainTurnReasoning(i % 2 ? "kiro" : "openrouter", "claude-sonnet-4.5")) hits++;
  }
  const perCallNs = ((performance.now() - t0) * 1e6) / rounds;
  process.stdout.write(`INFO  plain-turn gate: ${perCallNs.toFixed(0)} ns per answer\n`);
  check("the gate is cheap (under 5 us per answer)", hits === 0 && perCallNs < 5000);

  // What a provider that passes the gate pays per answer: the transcript key (a stable
  // serialisation and SHA-256 of the whole history). 200 messages, about 500 KB.
  const { buildAssistantMessageCacheKey } =
    await import("../../open-sse/services/reasoningCache.ts");
  const longTranscript = Array.from({ length: 200 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content: `turn ${i} ` + "x".repeat(2500),
  }));
  const keyRounds = 50;
  buildAssistantMessageCacheKey("scope", longTranscript as never, 199);
  const k0 = performance.now();
  let keyed = 0;
  for (let i = 0; i < keyRounds; i++) {
    if (buildAssistantMessageCacheKey("scope", longTranscript as never, 199)) keyed++;
  }
  const perKeyMs = (performance.now() - k0) / keyRounds;
  process.stdout.write(
    `INFO  plain-turn key, 200 messages / ${Math.round(
      JSON.stringify(longTranscript).length / 1024
    )} KB: ${perKeyMs.toFixed(2)} ms per answer\n`
  );
  check(
    "the transcript key is built (under 20 ms per answer)",
    keyed === keyRounds && perKeyMs < 20
  );
}

// ---- Custom OpenAI-compatible tools ----------------------------------------------------------
{
  const kept = [
    { type: "function", name: "f", parameters: { type: "object" } },
    { type: "custom", name: "apply_patch" },
    { type: "namespace", name: "mcp__x", tools: [{ name: "q" }] },
    { type: "local_shell" },
    { type: "tool_search" },
    { type: "image_generation" },
    { type: "command", name: "run" },
    { type: "function", function: { name: "g" } },
  ];
  const same = normalizeOpenAICompatibleTools(kept, FORMATS.OPENAI_RESPONSES);
  check(
    "Responses: tools its translator converts are kept, same array",
    same.tools === kept && same.dropped === 0
  );
  const hosted = [
    { type: "file_search", vector_store_ids: ["vs"] },
    { type: "code_interpreter", container: { type: "auto" } },
    { type: "mcp", server_label: "docs" },
    { type: "computer_use_preview", display_width: 1 },
    { type: "web_search" },
    { type: "web_search_preview", name: "search" },
    { type: "custom", name: "apply_patch" },
    null,
  ] as Array<Record<string, unknown>>;
  const out = normalizeOpenAICompatibleTools(hosted, FORMATS.OPENAI_RESPONSES);
  check(
    "Responses: nameless hosted tools and non-objects dropped and counted",
    out.dropped === 6,
    String(out.dropped)
  );
  check(
    "Responses: a named hosted tool becomes a function, the custom tool stays custom",
    out.tools.length === 2 &&
      out.tools[0].type === "function" &&
      (out.tools[0].function as Record<string, unknown>).name === "search" &&
      out.tools[1].type === "custom",
    JSON.stringify(out.tools)
  );
  check("Responses: the client's tool objects are not changed", !("function" in hosted[5]!));
  const chatSame = [{ type: "function", function: { name: "f" } }, { function: { name: "g" } }];
  check(
    "other formats: an all-function list is the same array",
    normalizeOpenAICompatibleTools(chatSame, FORMATS.OPENAI).tools === chatSame
  );
  const chat = normalizeOpenAICompatibleTools(
    [{ type: "custom", name: "x" }, { type: "local_shell" }],
    FORMATS.OPENAI
  );
  check(
    "other formats: unchanged rule (named -> function, nameless dropped)",
    chat.dropped === 1 && chat.tools.length === 1 && chat.tools[0].type === "function"
  );
}

// The plain-turn write follows the translator's own replay rule (one rule, read from there), so
// widening the translator can never leave plain-turn writes missing.
{
  const { isReasoningOnlyReplayTarget } = await import("../../open-sse/translator/index.ts");
  const pairs: Array<[string, string]> = [
    ["deepseek", "deepseek-v4-pro"],
    ["openrouter", "deepseek/deepseek-r2"],
    ["xiaomi-mimo", "mimo-v3"],
    ["moonshot", "kimi-k3-thinking"],
    ["kimi-coding", "kimi-k3"],
    ["kiro", "claude-opus-5.5"],
    ["claude", "claude-sonnet-5"],
    ["gemini", "gemini-3-pro-preview"],
  ];
  const disagree = pairs.filter(
    ([provider, model]) =>
      canReadBackPlainTurnReasoning(provider, model) !==
      (isReasoningOnlyReplayTarget(provider, model) && !provider.startsWith("kimi-coding"))
  );
  check(
    "plain-turn writes use the translator's replay rule (Kimi Coding excluded)",
    typeof isReasoningOnlyReplayTarget === "function" && disagree.length === 0,
    JSON.stringify(disagree)
  );
}

process.stdout.write(failed === 0 ? "PASS  all\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
