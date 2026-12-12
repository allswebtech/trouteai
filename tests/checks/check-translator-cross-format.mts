// Translator fixes that span several translators:
//   - a failed Claude tool result (is_error) and a call left without a result reach Kiro as
//     status "error" on both Kiro paths (TROUTEAI_KIRO_CLAUDE_DIRECT on and off); other
//     OpenAI-format upstreams see a "[tool_error: true]" first line;
//   - tool results pair with their own turn's calls first: a stray early copy no longer takes a
//     later turn's call, and a turn that repeats a call id keeps one result per call;
//   - a Claude `model_context_window_exceeded` stop is "length" for OpenAI-format clients;
//   - OpenRouter `anthropic/*` and Bedrock keep a lone marked text part as an array, OpenRouter
//     keeps tool markers, and OpenRouter gets 4 breakpoints at most (the last ones, copy-on-write);
//   - Gemini: tool results go as the tool's text (not parsed), `stop: null` is dropped, generated
//     call ids never equal a client id, and Gemini -> Claude tool names take the declared spelling;
//   - the Kiro Claude answer writer reads JSON-shaped textual calls of declared tools when given
//     the request's tools, and keeps their declared spelling;
//   - reasoning replay: `reasoning` and `reasoning_content` never both reach a replay upstream,
//     the placeholder a client echoes is not reasoning, replayed reasoning stays inside its
//     scope (API key and session) on the OpenAI and the Claude target paths, a Responses target
//     reports the OpenAI pivot's transcript (and counts no replay), and translateRequest never
//     changes the caller's messages;
//   - a Gemini thought signature stored by the answer stream is found by the next request on the
//     same connection; per-family scoping only once the store and the lookup scope alike.
// No network: the translators are called directly.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-translator-cross-format.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { translateRequest, translateResponse, initTranslators } =
  await import("../../open-sse/translator/index.ts");
const { claudeToOpenAIRequest } =
  await import("../../open-sse/translator/request/claude-to-openai.ts");
const { convertStopReason, claudeToOpenAIResponse } =
  await import("../../open-sse/translator/response/claude-to-openai.ts");
const { regroupToolResults } = await import("../../open-sse/translator/helpers/toolResultOrder.ts");
const { limitOpenAICacheBreakpoints } =
  await import("../../open-sse/translator/helpers/openaiHelper.ts");
const { createGeminiToolCallIdPairing } =
  await import("../../open-sse/translator/helpers/geminiToolCallIds.ts");
const { openaiToGeminiRequest } =
  await import("../../open-sse/translator/request/openai-to-gemini.ts");
const { geminiToOpenAIRequest } =
  await import("../../open-sse/translator/request/gemini-to-openai.ts");
const { antigravityToOpenAIRequest } =
  await import("../../open-sse/translator/request/antigravity-to-openai.ts");
const { geminiToClaudeResponse } =
  await import("../../open-sse/translator/response/gemini-to-claude.ts");
const { createClaudeAnswerWriter } =
  await import("../../open-sse/translator/response/kiro-to-claude.ts");
const { prepareClaudeRequest } = await import("../../open-sse/translator/helpers/claudeHelper.ts");
const { openaiToClaudeRequest } =
  await import("../../open-sse/translator/request/openai-to-claude.ts");
const reasoningCache = await import("../../open-sse/services/reasoningCache.ts");
const signatures = await import("../../open-sse/services/geminiThoughtSignatureStore.ts");
const { NON_ANTHROPIC_THINKING_PLACEHOLDER } =
  await import("../../open-sse/utils/reasoningPlaceholder.ts");
await initTranslators?.();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const json = (v: unknown) => JSON.stringify(v);
type Json = any;

const SWITCH = "TROUTEAI_KIRO_CLAUDE_DIRECT";
const savedSwitch = process.env[SWITCH];
function kiro(body: Json, direct: boolean): Json {
  process.env[SWITCH] = direct ? "1" : "0";
  try {
    return translateRequest(
      "claude",
      "kiro",
      "claude-sonnet-4.5",
      structuredClone(body),
      true,
      { providerSpecificData: {} },
      "kiro"
    );
  } finally {
    if (savedSwitch === undefined) delete process.env[SWITCH];
    else process.env[SWITCH] = savedSwitch;
  }
}
function kiroResults(payload: Json): Json[] {
  const turns = [
    ...(payload.conversationState.history || []).map((h: Json) => h.userInputMessage),
    payload.conversationState.currentMessage.userInputMessage,
  ].filter(Boolean);
  return turns.flatMap((t: Json) => t.userInputMessageContext?.toolResults || []);
}
const BASH = { name: "Bash", description: "", input_schema: { type: "object", properties: {} } };
const callBlock = (id: string, input: Json = {}) => ({ type: "tool_use", id, name: "Bash", input });
const res = (id: string, content: Json, extra: Json = {}) => ({
  type: "tool_result",
  tool_use_id: id,
  content,
  ...extra,
});

// --- failed tool results on both Kiro paths --------------------------------------------------
{
  const body = {
    model: "claude-sonnet-4.5",
    max_tokens: 100,
    tools: [BASH],
    messages: [
      { role: "user", content: "run" },
      { role: "assistant", content: [callBlock("t1"), callBlock("t2"), callBlock("t3")] },
      {
        role: "user",
        content: [
          res("t1", "Exit code 1", { is_error: true }),
          res("t2", "", { is_error: true }),
          res("t3", "fine"),
        ],
      },
    ],
  };
  for (const direct of [true, false]) {
    const results = kiroResults(kiro(body, direct));
    const by = (id: string) => results.find((r) => r.toolUseId === id);
    check(
      `${direct ? "direct" : "old"} path: an is_error result is status error with its own text`,
      by("t1")?.status === "error" && by("t1")?.content?.[0]?.text === "Exit code 1",
      json(by("t1"))
    );
    check(
      `${direct ? "direct" : "old"} path: an empty is_error result is status error, "(no output)"`,
      by("t2")?.status === "error" && by("t2")?.content?.[0]?.text === "(no output)",
      json(by("t2"))
    );
    check(
      `${direct ? "direct" : "old"} path: the normal result stays success`,
      by("t3")?.status === "success" && by("t3")?.content?.[0]?.text === "fine",
      json(by("t3"))
    );
  }
  const openai = claudeToOpenAIRequest("m", structuredClone(body), false, null) as Json;
  check(
    "other OpenAI-format upstreams: the failure is a first line",
    json(openai.messages.filter((m: Json) => m.role === "tool").map((m: Json) => m.content)) ===
      json(["[tool_error: true]\nExit code 1", "[tool_error: true]", "fine"])
  );
  // A call left without a result: interrupted, failed, on both paths and in every position.
  const shapes: Array<[string, Json[], string]> = [
    [
      "then the next message",
      [
        { role: "user", content: "go" },
        { role: "assistant", content: [callBlock("a")] },
        { role: "user", content: "stop" },
      ],
      "a",
    ],
    [
      "two calls, one result",
      [
        { role: "user", content: "go" },
        { role: "assistant", content: [callBlock("a"), callBlock("b")] },
        { role: "user", content: [res("a", "x")] },
      ],
      "b",
    ],
    [
      "the conversation ends on the call",
      [
        { role: "user", content: "go" },
        { role: "assistant", content: [callBlock("a")] },
      ],
      "a",
    ],
  ];
  for (const [name, messages, id] of shapes) {
    for (const direct of [true, false]) {
      const r = kiroResults(
        kiro({ model: "m", max_tokens: 10, tools: [BASH], messages }, direct)
      ).find((x) => x.toolUseId === id);
      check(
        `${direct ? "direct" : "old"} path, a call without a result (${name}): interrupted, status error`,
        r?.status === "error" &&
          r?.content?.[0]?.text === "The tool call was interrupted before it returned a result.",
        json(r)
      );
    }
  }
  const oldOpenAI = claudeToOpenAIRequest(
    "m",
    {
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: [callBlock("a")] },
      ],
    },
    false,
    null
  ) as Json;
  check(
    "other upstreams: an unanswered call still gets the plain placeholder",
    oldOpenAI.messages.at(-1)?.content === "[No response received]",
    json(oldOpenAI.messages.at(-1))
  );
}

// --- tool results pair with their own turn first ---------------------------------------------
{
  const SHAPE = {
    callIds: (m: Json) => (m.role === "assistant" && m.calls ? (m.calls as string[]) : null),
    isResult: (m: Json) => m.role === "tool",
    resultId: (m: Json) => m.id,
  };
  const items = [
    { role: "assistant", calls: ["r0"] },
    { role: "tool", id: "r0", tag: "late" },
    { role: "tool", id: "r0", tag: "stray" },
    { role: "user" },
    { role: "assistant", calls: ["r0", "r0", "r1"] },
    { role: "tool", id: "r0", tag: "err" },
    { role: "tool", id: "r0", tag: "ok" },
    { role: "tool", id: "r1", tag: "r1" },
  ];
  const out = regroupToolResults(items, SHAPE).map((m: Json) => m.tag ?? m.role);
  check(
    "a stray early copy does not take a later turn's call; a repeated id keeps both results in call order",
    json(out) === json(["assistant", "late", "user", "assistant", "err", "ok", "r1"]),
    json(out)
  );
  const early = regroupToolResults(
    [
      { role: "tool", id: "x", tag: "early" },
      { role: "assistant", calls: ["x"] },
      { role: "user" },
    ],
    SHAPE
  ).map((m: Json) => m.tag ?? m.role);
  check(
    "a result sent before its call still answers it when nothing else does",
    json(early) === json(["assistant", "early", "user"]),
    json(early)
  );
  const twice = regroupToolResults(
    [
      { role: "assistant", calls: ["x"] },
      { role: "tool", id: "x", tag: "1" },
      { role: "tool", id: "x", tag: "2" },
    ],
    SHAPE
  ).map((m: Json) => m.tag ?? m.role);
  check(
    "of two results for one call the first stays",
    json(twice) === json(["assistant", "1"]),
    json(twice)
  );
  // Through both Kiro paths: the failed result of a turn that repeats an id keeps its status.
  const body = {
    model: "m",
    max_tokens: 10,
    tools: [BASH],
    messages: [
      { role: "assistant", content: [callBlock("r0")] },
      { role: "user", content: [res("r0", "late"), res("r0", "")] },
      { role: "assistant", content: [{ type: "text", text: "again" }] },
      { role: "user", content: "go on" },
      { role: "assistant", content: [callBlock("r0", { n: 1 }), callBlock("r0", { n: 2 })] },
      { role: "user", content: [res("r0", "boom", { is_error: true }), res("r0", "fine")] },
    ],
  };
  for (const direct of [true, false]) {
    const p = kiro(body, direct);
    const cur = p.conversationState.currentMessage.userInputMessage;
    const results = cur.userInputMessageContext?.toolResults || [];
    check(
      `${direct ? "direct" : "old"} path: a repeated id's failed result stays "error"; the other is kept as text`,
      results.length === 1 &&
        results[0].status === "error" &&
        results[0].content?.[0]?.text === "boom" &&
        String(cur.content).includes("fine"),
      json(results) + " " + json(cur.content).slice(0, 120)
    );
  }
}

// --- Claude stop reasons for OpenAI-format clients -------------------------------------------
{
  check(
    "model_context_window_exceeded is length",
    convertStopReason("model_context_window_exceeded") === "length"
  );
  check(
    "refusal stays content_filter, an unknown one stop",
    convertStopReason("refusal") === "content_filter" && convertStopReason("x") === "stop"
  );
  const state: Json = { toolCalls: new Map() };
  claudeToOpenAIResponse(
    { type: "message_start", message: { id: "m1", model: "c", usage: { input_tokens: 3 } } },
    state
  );
  const out = claudeToOpenAIResponse(
    {
      type: "message_delta",
      delta: { stop_reason: "model_context_window_exceeded" },
      usage: { output_tokens: 2 },
    },
    state
  ) as Json[];
  check(
    "streamed: the final chunk says length",
    out?.some((c: Json) => c.choices?.[0]?.finish_reason === "length"),
    json(out)
  );
}

// --- cache breakpoints for OpenRouter anthropic/* and Bedrock ---------------------------------
{
  const EPH = { type: "ephemeral" };
  const claudeBody = () => ({
    model: "x",
    max_tokens: 10,
    system: [
      { type: "text", text: "s1" },
      { type: "text", text: "s2", cache_control: EPH },
    ],
    tools: [
      {
        name: "a",
        description: "",
        input_schema: { type: "object", properties: {} },
        cache_control: EPH,
      },
      {
        name: "b",
        description: "",
        input_schema: { type: "object", properties: {} },
        cache_control: EPH,
      },
    ],
    messages: [
      { role: "user", content: [{ type: "text", text: "u1", cache_control: EPH }] },
      { role: "assistant", content: "ok" },
      { role: "user", content: [{ type: "text", text: "plain" }] },
      { role: "assistant", content: "ok" },
      {
        role: "user",
        content: [{ type: "text", text: "last", cache_control: { type: "ephemeral", ttl: "1h" } }],
      },
    ],
  });
  const count = (v: unknown) => (JSON.stringify(v).match(/"cache_control"/g) || []).length;
  const translate = (provider: string, model: string, preserve = true) =>
    translateRequest("claude", "openai", model, claudeBody(), false, null, provider, null, {
      preserveCacheControl: preserve,
    }) as Json;

  const or = translate("openrouter", "anthropic/claude-sonnet-4-6");
  const users = or.messages.filter((m: Json) => m.role === "user");
  check(
    "OpenRouter anthropic/*: a lone marked text part stays an array with its marker",
    Array.isArray(users.at(-1).content) &&
      json(users.at(-1).content[0].cache_control) === json({ type: "ephemeral", ttl: "1h" }),
    json(users.at(-1))
  );
  check(
    "OpenRouter anthropic/*: an unmarked lone part is still a string",
    users[1].content === "plain",
    json(users[1])
  );
  check(
    "OpenRouter anthropic/*: 5 breakpoints -> 4, the earliest (the first tool) dropped",
    count(or) === 4 && or.tools[0].cache_control === undefined,
    String(count(or))
  );
  const many = translate("openrouter", "anthropic/claude-opus-4-5");
  const sys = many.messages.find((m: Json) => m.role === "system");
  check(
    "OpenRouter anthropic/*: the system marker survives the cap",
    Array.isArray(sys.content) && json(sys.content[1].cache_control) === json(EPH),
    json(sys)
  );
  for (const model of ["openai/gpt-5.5", "google/gemini-3-pro", "deepseek/deepseek-v4-pro"]) {
    check(
      `OpenRouter ${model}: no cache_control at all`,
      count(translate("openrouter", model)) === 0
    );
  }
  check(
    "OpenRouter anthropic/* without preservation: none",
    count(translate("openrouter", "anthropic/claude-sonnet-4-6", false)) === 0
  );
  const fewer = claudeBody();
  fewer.tools[1] = { ...fewer.tools[1], cache_control: undefined } as Json;
  delete (fewer.tools[1] as Json).cache_control;
  const orTools = translateRequest(
    "claude",
    "openai",
    "anthropic/claude-sonnet-4-6",
    fewer,
    false,
    null,
    "openrouter",
    null,
    { preserveCacheControl: true }
  ) as Json;
  check(
    "OpenRouter anthropic/*: within 4 nothing is dropped, the tool marker goes along",
    count(orTools) === 4 && orTools.tools[0].cache_control !== undefined,
    String(count(orTools))
  );
  const orToolMarked = translate("openrouter", "anthropic/claude-sonnet-4-6").tools;
  check(
    "OpenRouter anthropic/*: the later tool marker stays after the cap",
    json(orToolMarked[1].cache_control) === json(EPH)
  );

  const bedrock = translate("bedrock", "anthropic.claude-sonnet-4-5");
  const bUsers = bedrock.messages.filter((m: Json) => m.role === "user");
  check(
    "Bedrock: a lone marked text part stays an array for its cache point",
    Array.isArray(bUsers.at(-1).content) && bUsers.at(-1).content[0].cache_control !== undefined,
    json(bUsers.at(-1))
  );
  check(
    "Bedrock: tools get no cache_control field",
    bedrock.tools.every((t: Json) => t.cache_control === undefined)
  );
  const dash = translate("alibaba", "qwen3-max");
  check(
    "DashScope keeps its shape: a lone marked part collapses, no tool marker",
    dash.messages.filter((m: Json) => m.role === "user").at(-1).content === "last" &&
      dash.tools.every((t: Json) => t.cache_control === undefined),
    json(dash.messages.at(-1))
  );

  // The cap on an OpenAI-format body: last 4 stay, the caller's objects are not changed.
  const tool = { type: "function", function: { name: "t" }, cache_control: EPH };
  const part1 = { type: "text", text: "a", cache_control: EPH };
  const body = {
    tools: [tool],
    messages: [
      { role: "system", content: [part1, { type: "text", text: "b", cache_control: EPH }] },
      {
        role: "user",
        content: [
          { type: "text", text: "c", cache_control: EPH },
          { type: "text", text: "d", cache_control: EPH },
        ],
      },
    ],
  };
  const before = json(body);
  const copy: Json = { ...body };
  const dropped = limitOpenAICacheBreakpoints(copy);
  check(
    "cap: the earliest marker goes, the rest stay",
    dropped === 1 && copy.tools[0].cache_control === undefined && count(copy) === 4,
    `${dropped} ${count(copy)}`
  );
  check(
    "cap: copy-on-write (the caller's tools and parts unchanged)",
    json(body) === before && tool.cache_control === EPH && part1.cache_control === EPH
  );
  const six: Json = { ...body, tools: [tool, { ...tool }] };
  limitOpenAICacheBreakpoints(six);
  check(
    "cap: 6 markers -> 4, both tools dropped first",
    count(six) === 4 &&
      six.tools.every((t: Json) => !t.cache_control) &&
      six.messages[0].content[0].cache_control !== undefined
  );
  // A null marker is no breakpoint: it must not push a real one out.
  const withNull: Json = {
    tools: [{ ...tool, cache_control: null }],
    messages: [
      {
        role: "user",
        content: ["a", "b", "c", "d"].map((text) => ({ type: "text", text, cache_control: EPH })),
      },
    ],
  };
  check(
    "cap: a null marker does not count, the 4 real ones stay",
    limitOpenAICacheBreakpoints(withNull) === 0 &&
      withNull.messages[0].content.every((p: Json) => p.cache_control === EPH)
  );
  check(
    "cap: nothing to do on a body without markers or a non-object",
    limitOpenAICacheBreakpoints({ messages: [{ role: "user", content: "x" }] }) === 0 &&
      limitOpenAICacheBreakpoints(null) === 0
  );
}

// --- Gemini request side ------------------------------------------------------------------------
{
  const JSON_RESULT = '{"title":"Example","summary":"a page"}';
  const fromOpenAI = openaiToGeminiRequest(
    "gemini-2.5-pro",
    {
      messages: [
        { role: "user", content: "go" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "c1", type: "function", function: { name: "fetch", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "c1", content: JSON_RESULT },
      ],
      stop: null,
    },
    false
  ) as Json;
  const fr = fromOpenAI.contents
    .flatMap((c: Json) => c.parts)
    .find((p: Json) => p.functionResponse)?.functionResponse;
  check(
    "OpenAI -> Gemini: a JSON-looking tool result goes as the string",
    fr?.response?.result === JSON_RESULT,
    json(fr?.response)
  );
  check(
    "OpenAI -> Gemini: stop null sends no stopSequences",
    fromOpenAI.generationConfig?.stopSequences === undefined,
    json(fromOpenAI.generationConfig)
  );
  const stops = translateRequest(
    "openai",
    "gemini",
    "gemini-2.5-pro",
    { messages: [{ role: "user", content: "x" }], stop: ["", null, "END", 3] },
    false,
    null,
    "gemini"
  ) as Json;
  check(
    "OpenAI -> Gemini: only non-empty string stops",
    json(stops.generationConfig?.stopSequences) === json(["END"]),
    json(stops.generationConfig?.stopSequences)
  );
  const one = translateRequest(
    "openai",
    "gemini",
    "gemini-2.5-pro",
    { messages: [{ role: "user", content: "x" }], stop: "END" },
    false,
    null,
    "gemini"
  ) as Json;
  check(
    "OpenAI -> Gemini: a single stop string still goes",
    json(one.generationConfig?.stopSequences) === json(["END"])
  );
  const objectResult = openaiToGeminiRequest(
    "gemini-2.5-pro",
    {
      messages: [
        { role: "user", content: "go" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "c1", content: { $ref: "#/x", ok: true } },
      ],
    },
    false
  ) as Json;
  const ofr = objectResult.contents
    .flatMap((c: Json) => c.parts)
    .find((p: Json) => p.functionResponse)?.functionResponse;
  check(
    "OpenAI -> Gemini: an object result is not wrapped twice and has no $ key",
    ofr?.response?.result?.ok === true && !json(ofr).includes('"$ref"'),
    json(ofr?.response)
  );

  const fromClaude = translateRequest(
    "claude",
    "gemini",
    "gemini-2.5-pro",
    {
      model: "gemini-2.5-pro",
      max_tokens: 10,
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "fetch", input: {} }] },
        { role: "user", content: [res("t1", JSON_RESULT)] },
      ],
    },
    false,
    null,
    "gemini"
  ) as Json;
  // The tool_use has no thought signature, so its result is replayed as context text (Gemini 3
  // refuses an unsigned functionCall): the JSON-looking result is in it as written.
  const contextText = (payload: Json) =>
    payload.contents
      .flatMap((c: Json) => c.parts)
      .map((p: Json) => p.text)
      .find((t: unknown) => typeof t === "string" && t.startsWith("<previous_tool_result_context"));
  const cText = contextText(fromClaude);
  check(
    "Claude -> Gemini: a JSON-looking tool result goes as the string",
    cText ===
      `<previous_tool_result_context source="fetch">\n${JSON_RESULT}\n</previous_tool_result_context>`,
    json(cText)
  );
  const noContent = translateRequest(
    "claude",
    "gemini",
    "gemini-2.5-pro",
    {
      model: "g",
      max_tokens: 10,
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "f", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1" }] },
      ],
    },
    false,
    null,
    "gemini"
  ) as Json;
  const nText = contextText(noContent);
  check(
    "Claude -> Gemini: a result without content still answers with an empty result",
    nText === `<previous_tool_result_context source="f">\n\n</previous_tool_result_context>`,
    json(nText)
  );
}

// --- Gemini call ids never equal a client id ---------------------------------------------------
{
  const contents = [
    { role: "user", parts: [{ text: "go" }] },
    {
      role: "model",
      parts: [
        { functionCall: { name: "a", args: {} } },
        { functionCall: { id: "call_gemini_0", name: "b", args: {} } },
      ],
    },
    {
      role: "user",
      parts: [
        { functionResponse: { name: "a", response: {} } },
        { functionResponse: { id: "call_gemini_0", name: "b", response: {} } },
      ],
    },
  ];
  const out = geminiToOpenAIRequest("g", { contents: structuredClone(contents) }, false) as Json;
  const ids = out.messages.flatMap((m: Json) => (m.tool_calls || []).map((t: Json) => t.id));
  check(
    "Gemini -> OpenAI: the generated id skips the client's call_gemini_0",
    ids.length === 2 &&
      new Set(ids).size === 2 &&
      ids[1] === "call_gemini_0" &&
      ids[0] !== "call_gemini_0",
    json(ids)
  );
  const results = out.messages
    .filter((m: Json) => m.role === "tool")
    .map((m: Json) => m.tool_call_id);
  check(
    "Gemini -> OpenAI: each response answers its own call",
    json(results) === json(ids),
    json(results)
  );
  const ag = antigravityToOpenAIRequest(
    "g",
    {
      request: {
        contents: structuredClone(contents).map((c) => ({
          ...c,
          parts: c.parts.map((p: Json) =>
            p.functionCall?.id
              ? { functionCall: { ...p.functionCall, id: "call_antigravity_0" } }
              : p.functionResponse?.id
                ? { functionResponse: { ...p.functionResponse, id: "call_antigravity_0" } }
                : p
          ),
        })),
      },
    },
    false
  ) as Json;
  const agIds = ag.messages.flatMap((m: Json) => (m.tool_calls || []).map((t: Json) => t.id));
  check(
    "Antigravity -> OpenAI: the generated id skips the client's id",
    agIds.length === 2 && new Set(agIds).size === 2,
    json(agIds)
  );
  const pairing = createGeminiToolCallIdPairing("p_", [
    null,
    { parts: null },
    { parts: [null, 5, { functionCall: { id: "p_0" } }, { functionResponse: { id: "p_1" } }] },
  ]);
  const gen = [pairing.callId({ name: "x" }), pairing.callId({ name: "y" })];
  check(
    "pairing: malformed contents are skipped, both client ids avoided",
    json(gen) === json(["p_2", "p_3"]),
    json(gen)
  );
  const plain = createGeminiToolCallIdPairing("p_");
  check(
    "pairing: without contents the ids are as before",
    plain.callId({ name: "x" }) === "p_0" && plain.callId({ name: "x" }) === "p_1"
  );
}

// --- Gemini -> Claude tool names --------------------------------------------------------------
{
  const name = (raw: string, declared: string[]) => {
    const state: Json = {
      toolSchemas: new Map(declared.map((n) => [n, { type: "object", properties: {} }])),
    };
    const events = geminiToClaudeResponse(
      { candidates: [{ content: { parts: [{ functionCall: { name: raw, args: {} } }] } }] },
      state
    ) as Json[];
    return events.find((e: Json) => e.content_block?.type === "tool_use")?.content_block?.name;
  };
  check(
    "Gemini -> Claude: a declared Read stays Read",
    name("Read", ["Read"]) === "Read",
    String(name("Read", ["Read"]))
  );
  check(
    "Gemini -> Claude: read for a declared Read becomes Read",
    name("read", ["Read"]) === "Read"
  );
  check("Gemini -> Claude: a declared read stays read", name("read", ["read"]) === "read");
  check(
    "Gemini -> Claude: an undeclared other name is unchanged",
    name("my_tool", ["Read"]) === "my_tool"
  );
}

// --- Kiro Claude answer writer with the request's tools ----------------------------------------
{
  const run = (declaredTools: unknown, texts: string[]) => {
    const chunks: string[] = [];
    const dec = new TextDecoder();
    const state: Json = {};
    const w = createClaudeAnswerWriter(
      { enqueue: (c: Uint8Array) => chunks.push(dec.decode(c)) } as Json,
      state,
      "qwen3-coder-480b",
      declaredTools === undefined ? {} : { declaredTools }
    );
    w.start();
    for (const t of texts) w.text(t);
    w.finish();
    return chunks
      .join("")
      .split("\n")
      .filter((l) => l.startsWith("data: "))
      .map((l) => JSON.parse(l.slice(6)));
  };
  const tools = [{ name: "Read", input_schema: { type: "object", properties: {} } }];
  const toolNames = (events: Json[]) =>
    events.filter((e) => e.content_block?.type === "tool_use").map((e) => e.content_block.name);
  const withTools = run(tools, [
    '<tool_call>{"name":"read","arguments":{"file_path":"/a"}}</tool_call>',
  ]);
  check(
    "Kiro writer with tools: a JSON-shaped call of a declared tool is a tool call, declared spelling",
    json(toolNames(withTools)) === json(["Read"]),
    json(toolNames(withTools))
  );
  const undeclared = run(tools, ['<tool_call>{"name":"delete_all","arguments":{}}</tool_call>']);
  check(
    "Kiro writer with tools: an undeclared JSON-shaped call stays text",
    toolNames(undeclared).length === 0
  );
  const without = run(undefined, [
    '<tool_call>{"name":"Read","arguments":{}}</tool_call>',
    '<invoke name="Read"><parameter name="p">x</parameter></invoke>',
  ]);
  check(
    "Kiro writer without tools: only <invoke> is read and its name kept",
    json(toolNames(without)) === json(["Read"]),
    json(toolNames(without))
  );
  const invokeLower = run(tools, [
    '<invoke name="read"><parameter name="p">x</parameter></invoke>',
  ]);
  check(
    "Kiro writer with tools: an <invoke> name gets the declared spelling",
    json(toolNames(invokeLower)) === json(["Read"]),
    json(toolNames(invokeLower))
  );
}

// --- reasoning replay ---------------------------------------------------------------------------
{
  const history = (assistant: Json) => ({
    messages: [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "ok",
        tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }],
        ...assistant,
      },
      { role: "tool", tool_call_id: "c1", content: "r" },
      { role: "user", content: "say ok" },
    ],
  });
  for (const [provider, model] of [
    ["glm", "glm-4.6-thinking"],
    ["moonshot", "kimi-k2.5"],
  ]) {
    const both = translateRequest(
      "openai",
      "openai",
      model,
      { model, ...history({ reasoning: "dup", reasoning_content: "dup" }) },
      true,
      null,
      provider
    ) as Json;
    const a = both.messages.find((m: Json) => m.role === "assistant");
    check(
      `${provider}: reasoning and reasoning_content -> reasoning_content only`,
      a.reasoning_content === "dup" && !("reasoning" in a),
      json(a)
    );
    const only = translateRequest(
      "openai",
      "openai",
      model,
      { model, ...history({ reasoning: "only" }) },
      true,
      null,
      provider
    ) as Json;
    const b = only.messages.find((m: Json) => m.role === "assistant");
    check(
      `${provider}: reasoning alone becomes reasoning_content`,
      b.reasoning_content === "only" && !("reasoning" in b),
      json(b)
    );
    const echoed = translateRequest(
      "openai",
      "openai",
      model,
      {
        model,
        ...history({ reasoning: "real", reasoning_content: NON_ANTHROPIC_THINKING_PLACEHOLDER }),
      },
      true,
      null,
      provider
    ) as Json;
    const c = echoed.messages.find((m: Json) => m.role === "assistant");
    check(
      `${provider}: real reasoning beside an echoed placeholder becomes reasoning_content`,
      c.reasoning_content === "real" && !("reasoning" in c),
      json(c)
    );
    const echoedBoth = translateRequest(
      "openai",
      "openai",
      model,
      {
        model,
        ...history({ reasoning: NON_ANTHROPIC_THINKING_PLACEHOLDER }),
      },
      true,
      null,
      provider
    ) as Json;
    const d = echoedBoth.messages.find((m: Json) => m.role === "assistant");
    check(
      `${provider}: an echoed placeholder in reasoning is not promoted as real reasoning`,
      !("reasoning" in d) && d.reasoning_content !== "real",
      json(d)
    );
  }

  // Scoped tool-call reasoning.
  const scopeA = reasoningCache.buildReasoningCacheScope("key-a", "s1");
  const scopeB = reasoningCache.buildReasoningCacheScope("key-b", "s1");
  reasoningCache.cacheReasoning(
    reasoningCache.buildToolCallCacheKey(scopeA, "call_0"),
    "deepseek",
    "deepseek-v4-pro",
    "A's reasoning"
  );
  reasoningCache.cacheReasoning("call_9", "deepseek", "deepseek-v4-pro", "unscoped");
  const toolTurn = (id: string, extra: Json = {}) => ({
    model: "deepseek-v4-pro",
    reasoning_effort: "high",
    messages: [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id, type: "function", function: { name: "f", arguments: "{}" } }],
        ...extra,
      },
      { role: "tool", tool_call_id: id, content: "r" },
    ],
  });
  const replay = (body: Json, scope?: string) =>
    (
      translateRequest(
        "openai",
        "openai",
        "deepseek-v4-pro",
        body,
        true,
        null,
        "deepseek",
        null,
        scope ? { reasoningCacheScope: scope } : {}
      ) as Json
    ).messages.find((m: Json) => m.role === "assistant");
  check(
    "scope A gets A's reasoning for call_0",
    replay(toolTurn("call_0"), scopeA)?.reasoning_content === "A's reasoning"
  );
  check(
    "scope B never gets A's reasoning for call_0",
    replay(toolTurn("call_0"), scopeB)?.reasoning_content === NON_ANTHROPIC_THINKING_PLACEHOLDER,
    json(replay(toolTurn("call_0"), scopeB))
  );
  check(
    "no scope: A's scoped entry is not found",
    replay(toolTurn("call_0"))?.reasoning_content === NON_ANTHROPIC_THINKING_PLACEHOLDER
  );
  check(
    "no scope: the plain id still works",
    replay(toolTurn("call_9"))?.reasoning_content === "unscoped"
  );
  check(
    "the client's own reasoning is never replaced",
    replay(toolTurn("call_0", { reasoning_content: "mine" }), scopeA)?.reasoning_content === "mine"
  );
  check(
    "an echoed placeholder counts as absent: the cache answers",
    replay(toolTurn("call_0", { reasoning_content: NON_ANTHROPIC_THINKING_PLACEHOLDER }), scopeA)
      ?.reasoning_content === "A's reasoning"
  );

  // Plain assistant turns keyed on the transcript inside a scope.
  const userTurn = { role: "user", content: "what is 2+2" };
  const answer = { role: "assistant", content: "4", reasoning_content: "adding two and two" };
  reasoningCache.cacheReasoningFromAssistantMessage(answer, "deepseek", "deepseek-v4-pro", {
    scope: scopeA,
    historyMessages: [userTurn],
  });
  const plainBody = () => ({
    model: "deepseek-v4-pro",
    reasoning_effort: "high",
    messages: [
      userTurn,
      { role: "assistant", content: "4" },
      { role: "user", content: "and 3+3?" },
    ],
  });
  check(
    "plain turn: replayed in its scope",
    replay(plainBody(), scopeA)?.reasoning_content === "adding two and two",
    json(replay(plainBody(), scopeA))
  );
  check(
    "plain turn: another scope gets the placeholder",
    replay(plainBody(), scopeB)?.reasoning_content === NON_ANTHROPIC_THINKING_PLACEHOLDER
  );

  // Responses target: the OpenAI pivot's transcript is reported for the write side, and the
  // reasoning replayed on the pivot reaches the Responses body as a reasoning item, so that one
  // replay is counted (a count with nothing sent upstream would overstate the cache).
  let reported: Json = null;
  const statsBefore = reasoningCache.getReasoningCacheServiceStats();
  const responses = translateRequest(
    "openai",
    "openai-responses",
    "deepseek-v4-flash",
    plainBody(),
    true,
    null,
    "opencode-go",
    null,
    { reasoningCacheScope: scopeA, onReasoningReplayHistory: (m) => (reported = m) }
  ) as Json;
  check(
    "Responses target: the pivot transcript is reported (roles and content, no reasoning)",
    Array.isArray(reported) &&
      json(reported) ===
        json([
          { role: "user", content: "what is 2+2" },
          { role: "assistant", content: "4" },
          { role: "user", content: "and 3+3?" },
        ]),
    json(reported)
  );
  check(
    "Responses target: the body is a Responses body",
    Array.isArray(responses.input) && responses.messages === undefined
  );
  const statsAfter = reasoningCache.getReasoningCacheServiceStats();
  const sentReasoning = (responses.input ?? []).filter((item: Json) => item?.type === "reasoning");
  check(
    "Responses target: the replayed reasoning reaches the Responses body before its answer",
    sentReasoning.length === 1 &&
      json(sentReasoning[0].content) ===
        json([{ type: "reasoning_text", text: "adding two and two" }]) &&
      responses.input.indexOf(sentReasoning[0]) === 1,
    json(responses.input)
  );
  check(
    "Responses target: that replay is counted once",
    statsAfter.replays === statsBefore.replays + 1 && statsAfter.hits === statsBefore.hits + 1,
    `${statsBefore.replays}->${statsAfter.replays}, hits ${statsBefore.hits}->${statsAfter.hits}`
  );
  let claudeReported: Json = null;
  translateRequest(
    "claude",
    "openai-responses",
    "deepseek-v4-flash",
    {
      model: "deepseek-v4-flash",
      max_tokens: 10,
      thinking: { type: "enabled", budget_tokens: 1024 },
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "yo" },
        { role: "user", content: "next" },
      ],
    },
    true,
    null,
    "opencode-go",
    null,
    { onReasoningReplayHistory: (m) => (claudeReported = m) }
  );
  check(
    "Responses target from a Claude client: the transcript is reported too",
    Array.isArray(claudeReported) && claudeReported.length === 3,
    json(claudeReported)
  );
  let notReasoner: Json = "unset";
  translateRequest(
    "openai",
    "openai-responses",
    "gpt-5.5",
    { model: "gpt-5.5", messages: [{ role: "user", content: "x" }] },
    true,
    null,
    "openai",
    null,
    { onReasoningReplayHistory: (m) => (notReasoner = m) }
  );
  check("Responses target that replays nothing: no report", notReasoner === "unset");

  // The caller's messages are never changed.
  const callerBody = toolTurn("call_0");
  const frozen = json(callerBody);
  translateRequest(
    "openai",
    "openai",
    "deepseek-v4-pro",
    callerBody,
    true,
    null,
    "deepseek",
    null,
    { reasoningCacheScope: scopeA }
  );
  check("OpenAI path: the caller's messages are unchanged", json(callerBody) === frozen);
  // Tool call repair (type, ids, result ids) works on the translator's own copies: a combo's next
  // target gets the messages as the client sent them.
  const unrepaired = {
    messages: [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "x",
        reasoning_content: "r",
        refusal: null,
        tool_calls: [{ function: { name: "f", arguments: "{}" } }],
      },
      { role: "tool", content: "r" },
    ],
  };
  const unrepairedBefore = json(unrepaired);
  const repaired = translateRequest(
    "openai",
    "openai",
    "gpt-x",
    unrepaired,
    true,
    null,
    "openai"
  ) as Json;
  check(
    "tool call repair: the caller's messages are unchanged, the translated ones repaired",
    json(unrepaired) === unrepairedBefore &&
      repaired.messages[1].tool_calls[0].type === "function" &&
      typeof repaired.messages[1].tool_calls[0].id === "string" &&
      repaired.messages[2].tool_call_id === repaired.messages[1].tool_calls[0].id,
    json(unrepaired).slice(0, 200)
  );
  const claudeCaller = {
    model: "kimi-k2.5",
    max_tokens: 10,
    thinking: { type: "enabled", budget_tokens: 1024 },
    messages: [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "on it" },
          { type: "tool_use", id: "call_0", name: "f", input: {} },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_0", content: "r" }] },
    ],
  };
  const claudeFrozen = json(claudeCaller);
  const claudeOut = translateRequest(
    "claude",
    "claude",
    "kimi-k2.5",
    claudeCaller,
    true,
    null,
    "moonshot",
    null,
    { reasoningCacheScope: scopeA }
  ) as Json;
  const claudeAssistant = claudeOut.messages.find((m: Json) => m.role === "assistant");
  check(
    "Claude path: the caller's content blocks are unchanged",
    json(claudeCaller) === claudeFrozen
  );
  check(
    "Claude path: the scoped reasoning goes in a thinking block before the tool use",
    claudeAssistant.content.some(
      (b: Json) => b.type === "thinking" && b.thinking === "A's reasoning"
    ),
    json(claudeAssistant.content).slice(0, 200)
  );

  // prepareClaudeRequest (non-Anthropic Claude-shape target) reads inside the scope too.
  const prepared = (scope?: string) =>
    prepareClaudeRequest(
      {
        model: "glm-4.6",
        thinking: { type: "enabled", budget_tokens: 1024 },
        messages: [
          { role: "user", content: "go" },
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "call_0", name: "f", input: {} }],
          },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "call_0", content: "r" }] },
        ],
      } as Json,
      "glm",
      false,
      "glm-4.6",
      scope ? { reasoningCacheScope: scope } : {}
    ) as Json;
  const thinkingOf = (b: Json) =>
    b.messages[1].content.find((x: Json) => x.type === "thinking")?.thinking;
  check(
    "Claude-shape target: the scoped tool reasoning is read",
    thinkingOf(prepared(scopeA)) === "A's reasoning",
    String(thinkingOf(prepared(scopeA)))
  );
  check(
    "Claude-shape target: another scope gets the placeholder",
    thinkingOf(prepared(scopeB)) === NON_ANTHROPIC_THINKING_PLACEHOLDER
  );

  // Cost of the plain-turn keys: one pass over the history per request (DeepSeek, with a scope).
  const long = {
    model: "deepseek-v4-pro",
    reasoning_effort: "high",
    messages: Array.from({ length: 400 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      content: `${"turn text ".repeat(50)}${i}`,
    })),
  };
  const t0 = performance.now();
  for (let i = 0; i < 20; i++) {
    translateRequest("openai", "openai", "deepseek-v4-pro", long, true, null, "deepseek", null, {
      reasoningCacheScope: scopeA,
    });
  }
  const perRequest = (performance.now() - t0) / 20;
  check(
    `400-message DeepSeek request with a scope: ${perRequest.toFixed(1)} ms per translation`,
    perRequest < 250
  );
}

// --- Gemini thought signatures: the answer stream stores, the next request finds -------------
// The store (createSSEStream's namespace for the connection) and the lookup (translateRequest's
// signatureNamespace) must key a signature the same way, or a Gemini 3 tool loop loses it. This
// goes through both real paths, so it fails when only one side scopes the key.
{
  const { createSSEStream } = await import("../../open-sse/utils/stream.ts");
  signatures.clearGeminiThoughtSignatures?.();
  const conn = "conn-sig-1";
  const model = "gemini-3-pro-preview";
  const sig = "R2VtaW5pU2lnbmF0dXJlRm9yVGVzdHMxMjM0NTY3ODkwYWJjZGVmZ2hpams=";
  const answer = {
    candidates: [
      {
        content: {
          role: "model",
          parts: [
            {
              functionCall: { id: "call_s", name: "f", args: {} },
              thoughtSignature: sig,
            },
          ],
        },
        finishReason: "STOP",
      },
    ],
    usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
    modelVersion: model,
  };
  const upstream = new Response(`data: ${JSON.stringify(answer)}\n\n`)
    .body as ReadableStream<Uint8Array>;
  const relayed = await new Response(
    upstream.pipeThrough(
      createSSEStream({
        targetFormat: "gemini",
        sourceFormat: "openai",
        provider: "gemini",
        model,
        connectionId: conn,
        body: { model, messages: [{ role: "user", content: "go" }] },
      }) as never
    )
  ).text();
  check(
    "Gemini stream: the client gets the call",
    relayed.includes('"call_s"'),
    relayed.slice(0, 160)
  );
  const next = (namespace: string) =>
    translateRequest(
      "openai",
      "gemini",
      model,
      {
        messages: [
          { role: "user", content: "go" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "call_s", type: "function", function: { name: "f", arguments: "{}" } },
            ],
          },
          { role: "tool", tool_call_id: "call_s", content: "r" },
        ],
      },
      false,
      null,
      "gemini",
      null,
      { signatureNamespace: namespace }
    ) as Json;
  const callOf = (out: Json) =>
    out.contents.flatMap((c: Json) => c.parts).find((p: Json) => p.functionCall);
  const found = callOf(next(conn));
  check(
    "Gemini: the signature the answer stream stored is found by the next request",
    found?.thoughtSignature === sig,
    String(json(found)).slice(0, 160)
  );
  const other = callOf(next("conn-sig-2"));
  check(
    "Gemini: another connection does not get it",
    other?.thoughtSignature !== sig,
    String(json(other)).slice(0, 160)
  );
  // A Claude model on the same connection (Antigravity serves both in the Gemini format) must not
  // replay a Gemini signature: the key carries the model family.
  const claudeOut = translateRequest(
    "openai",
    "gemini",
    "claude-sonnet-4-5",
    {
      messages: [
        { role: "user", content: "go" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_s", type: "function", function: { name: "f", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "call_s", content: "r" },
      ],
    },
    false,
    null,
    "gemini",
    null,
    { signatureNamespace: conn }
  ) as Json;
  const claudeCall = callOf(claudeOut);
  check(
    "Gemini: a Claude model on the same connection does not get the Gemini signature",
    claudeCall?.thoughtSignature !== sig,
    String(json(claudeCall)).slice(0, 160)
  );

  // The same round trip without streaming: the non-streamed answer stores under the scoped key.
  signatures.clearGeminiThoughtSignatures?.();
  const { translateNonStreamingResponse } =
    await import("../../open-sse/handlers/responseTranslator.ts");
  translateNonStreamingResponse(answer, "gemini", "openai", null, null, undefined, undefined, {
    signatureNamespace: signatures.scopeGeminiThoughtSignatureNamespace(conn, model),
  });
  const foundNonStream = callOf(next(conn));
  check(
    "Gemini non-streamed: the signature the answer stored is found by the next request",
    foundNonStream?.thoughtSignature === sig,
    String(json(foundNonStream)).slice(0, 160)
  );
  check(
    "Gemini non-streamed: another connection does not get it",
    callOf(next("conn-sig-2"))?.thoughtSignature !== sig
  );
}

// --- null tools for a Claude target ------------------------------------------------------------
{
  let status = 0;
  try {
    openaiToClaudeRequest(
      "claude-x",
      { messages: [{ role: "user", content: "x" }], tools: [null] },
      false
    );
  } catch (error) {
    status = (error as { statusCode?: number }).statusCode ?? -1;
  }
  check(
    "OpenAI -> Claude: a null tools entry is a 400, not a TypeError",
    status === 400,
    String(status)
  );
  const out = openaiToClaudeRequest(
    "claude-x",
    {
      messages: [{ role: "user", content: "x" }],
      tools: [
        5,
        "x",
        { type: "function", function: { name: "ok", parameters: { type: "object" } } },
      ],
    },
    false
  ) as Json;
  check(
    "OpenAI -> Claude: non-object entries are dropped",
    out.tools?.length === 1,
    json(out.tools)
  );
}

// --- Claude Code's diagnostics field ------------------------------------------------------------
{
  const { stripUnsupportedParams } = await import("../../open-sse/translator/paramSupport.ts");
  for (const model of ["claude-opus-5", "claude-haiku-4-5-20251001", "anthropic/claude-sonnet-5"]) {
    const body: Json = { model, messages: [], diagnostics: { client: "cli" }, max_tokens: 5 };
    stripUnsupportedParams("claude", model, body);
    check(
      `${model}: diagnostics dropped, the rest kept`,
      !("diagnostics" in body) && body.max_tokens === 5
    );
  }
  const other: Json = { model: "gpt-5.5", diagnostics: { x: 1 } };
  stripUnsupportedParams("openai", "gpt-5.5", other);
  check("a non-Claude model keeps a field of that name", "diagnostics" in other);
}

void translateResponse;
process.stdout.write(failed ? `\n${failed} FAILED\n` : "\nall passed\n");
process.exit(failed ? 1 : 0);
