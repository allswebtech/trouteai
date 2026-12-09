// Gemini / Antigravity answers: buffered answers keep the cache-read and thinking token figures,
// tool schemas lose the `errorMessage` and `cache_control` keywords Gemini refuses, and the
// synthetic `reason` argument the schema cleaner adds to parameter-less tools never reaches the
// client (streamed to Chat and Claude clients, and not streamed; tools declared without any
// parameters; tool maps read from the client body or from the Gemini body as sent). No network.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-b-gemini-answers.mts
import { parseSSEToGeminiResponse } from "../../open-sse/handlers/sseParser/geminiResponse.ts";
import { translateNonStreamingResponse } from "../../open-sse/handlers/responseTranslator.ts";
import { cleanJSONSchemaForAntigravity } from "../../open-sse/translator/helpers/geminiHelper.ts";
import { buildGeminiTools } from "../../open-sse/translator/helpers/geminiToolsSanitizer.ts";
import { stripGeminiPlaceholderArgs } from "../../open-sse/translator/helpers/geminiPlaceholderArgs.ts";
import { geminiToOpenAIResponse } from "../../open-sse/translator/response/gemini-to-openai.ts";
import { geminiToClaudeResponse } from "../../open-sse/translator/response/gemini-to-claude.ts";
import { extractToolSchemaMap } from "../../open-sse/translator/response/openai-responses/toolSchemas.ts";
import { initState } from "../../open-sse/translator/index.ts";
import { FORMATS } from "../../open-sse/translator/formats.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
type Rec = Record<string, any>;
const flat = (out: unknown): Rec[] => (Array.isArray(out) ? out : out ? [out] : []) as Rec[];
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// --- buffered usage: cache reads and thinking tokens -------------------------------------------
const buffered = (frames: Rec[], done = true) =>
  frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + (done ? "data: [DONE]\n\n" : "");
const textFrame = { response: { candidates: [{ content: { parts: [{ text: "hello" }] } }] } };
const usageFrame = (um: Rec, nested = true) =>
  nested
    ? { response: { candidates: [{ finishReason: "STOP" }], usageMetadata: um } }
    : { candidates: [{ finishReason: "STOP" }], usageMetadata: um };
{
  const parsed = parseSSEToGeminiResponse(
    buffered([
      textFrame,
      usageFrame({
        promptTokenCount: 18020,
        candidatesTokenCount: 4,
        cachedContentTokenCount: 17000,
        totalTokenCount: 18024,
      }),
    ]),
    "gemini-2.5-flash"
  ) as Rec;
  check(
    "cache reads become prompt_tokens_details.cached_tokens",
    same(parsed.usage, {
      prompt_tokens: 18020,
      completion_tokens: 4,
      total_tokens: 18024,
      prompt_tokens_details: { cached_tokens: 17000 },
    }),
    JSON.stringify(parsed.usage)
  );
  const claude = translateNonStreamingResponse(parsed, FORMATS.OPENAI, FORMATS.CLAUDE) as Rec;
  check(
    "a Claude client gets the uncached input and cache_read_input_tokens",
    claude.usage?.input_tokens === 1020 && claude.usage?.cache_read_input_tokens === 17000,
    JSON.stringify(claude.usage)
  );
}
for (const [name, um] of [
  ["zero", { cachedContentTokenCount: 0 }],
  ["missing", {}],
  ["larger than the prompt", { cachedContentTokenCount: 99999 }],
  ["negative", { cachedContentTokenCount: -5 }],
  ["not a number", { cachedContentTokenCount: "17000" }],
] as const) {
  const parsed = parseSSEToGeminiResponse(
    buffered([
      textFrame,
      usageFrame({ promptTokenCount: 100, candidatesTokenCount: 4, totalTokenCount: 104, ...um }),
    ]),
    "m"
  ) as Rec;
  check(
    `cache count ${name}: the plain usage shape`,
    same(parsed.usage, { prompt_tokens: 100, completion_tokens: 4, total_tokens: 104 }),
    JSON.stringify(parsed.usage)
  );
}
{
  const parsed = parseSSEToGeminiResponse(
    buffered([
      textFrame,
      usageFrame({
        promptTokenCount: 50,
        candidatesTokenCount: 10,
        thoughtsTokenCount: 30,
        totalTokenCount: 90,
      }),
    ]),
    "m"
  ) as Rec;
  check(
    "thinking tokens count in completion_tokens and as reasoning_tokens",
    parsed.usage?.completion_tokens === 40 &&
      parsed.usage?.completion_tokens_details?.reasoning_tokens === 30 &&
      parsed.usage?.total_tokens === 90,
    JSON.stringify(parsed.usage)
  );
}
{
  // Cumulative snapshots: the last one that omits a figure keeps the earlier one.
  const parsed = parseSSEToGeminiResponse(
    buffered([
      {
        response: {
          candidates: [{ content: { parts: [{ text: "a" }] } }],
          usageMetadata: { promptTokenCount: 200, cachedContentTokenCount: 150 },
        },
      },
      usageFrame({ candidatesTokenCount: 7 }),
    ]),
    "m"
  ) as Rec;
  check(
    "a later snapshot without the prompt or cache figure keeps them",
    parsed.usage?.prompt_tokens === 200 &&
      parsed.usage?.prompt_tokens_details?.cached_tokens === 150 &&
      parsed.usage?.completion_tokens === 7 &&
      parsed.usage?.total_tokens === 207,
    JSON.stringify(parsed.usage)
  );
}
{
  const parsed = parseSSEToGeminiResponse(
    buffered([
      textFrame,
      usageFrame(
        { promptTokenCount: 30, candidatesTokenCount: 3, cachedContentTokenCount: 20 },
        false
      ),
    ]),
    "m"
  ) as Rec;
  check(
    "usageMetadata at the top level (native Gemini) is read too",
    parsed.usage?.prompt_tokens === 30 &&
      parsed.usage?.prompt_tokens_details?.cached_tokens === 20 &&
      parsed.usage?.total_tokens === 33,
    JSON.stringify(parsed.usage)
  );
}

// --- tool schema keywords Gemini refuses -------------------------------------------------------
{
  const cleaned = cleanJSONSchemaForAntigravity({
    type: "object",
    errorMessage: "bad",
    cache_control: { type: "ephemeral" },
    properties: {
      cache_control: { type: "string", errorMessage: { type: "x" } },
      errorMessage: { type: "string" },
      nested: { type: "object", properties: { a: { type: "string", cache_control: {} } } },
      metadata: "object",
    },
    required: ["cache_control"],
  }) as Rec;
  const text = JSON.stringify(cleaned);
  check(
    "errorMessage and cache_control keywords removed at every schema node",
    !("errorMessage" in cleaned) &&
      !("cache_control" in cleaned) &&
      !("errorMessage" in cleaned.properties.cache_control) &&
      !("cache_control" in cleaned.properties.nested.properties.a),
    text
  );
  check(
    "parameters named cache_control and errorMessage are kept",
    cleaned.properties.cache_control?.type === "string" &&
      cleaned.properties.errorMessage?.type === "string" &&
      same(cleaned.required, ["cache_control"]),
    text
  );
  check(
    "a shorthand property entry becomes a schema object",
    cleaned.properties.metadata?.type === "object",
    JSON.stringify(cleaned.properties.metadata)
  );
}

// --- synthetic `reason` argument -----------------------------------------------------------------
const clientTools = [
  {
    type: "function",
    function: { name: "TaskList", parameters: { type: "object", properties: {} } },
  },
  { type: "function", function: { name: "NoParams" } },
  {
    type: "function",
    function: {
      name: "Explain",
      parameters: {
        type: "object",
        properties: { reason: { type: "string", description: "Why" } },
        required: ["reason"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "Deep",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          options: { type: "object", properties: {} },
          items: { type: "array", items: { type: "object" } },
        },
      },
    },
  },
];
const schemas = extractToolSchemaMap({ tools: clientTools });
{
  // The request side still sends the placeholder (Gemini refuses an empty OBJECT).
  const tools = buildGeminiTools(clientTools) as Rec[];
  const decl = tools[0].functionDeclarations.find((d: Rec) => d.name === "TaskList");
  check(
    "the request keeps the placeholder property",
    same(Object.keys(decl.parameters.properties), ["reason"]) &&
      same(decl.parameters.required, ["reason"])
  );
}
check(
  "TaskList: the injected reason is dropped",
  same(stripGeminiPlaceholderArgs("TaskList", { reason: "list tasks" }, schemas), {})
);
{
  // A tool declared with no parameters at all (allowed by OpenAI) is sent with the placeholder
  // too, so its injected reason goes. The map's other users never see an empty schema for it.
  check(
    "a tool without any parameters: the injected reason is dropped",
    same(stripGeminiPlaceholderArgs("NoParams", { reason: "x" }, schemas), {})
  );
  check(
    "a tool without any parameters gets no entry in the shared schema map",
    schemas?.has("NoParams") === false && schemas?.has("TaskList") === true
  );
  const onlyNoParams = extractToolSchemaMap({
    tools: [{ type: "function", function: { name: "get_time" } }],
  });
  check(
    "only parameter-less tools: an empty shared map, the reason still dropped",
    onlyNoParams?.size === 0 &&
      same(stripGeminiPlaceholderArgs("get_time", { reason: "x" }, onlyNoParams), {}) &&
      same(stripGeminiPlaceholderArgs("GET_TIME", { reason: "x" }, onlyNoParams), {})
  );
  const args = { when: "now", reason: "x" };
  check(
    "a parameter-less tool: only the reason key goes, other keys stay",
    same(stripGeminiPlaceholderArgs("get_time", args, onlyNoParams), { when: "now" }) &&
      args.reason === "x"
  );
  check("a body without tools still gives no map", extractToolSchemaMap({ messages: [] }) === null);
}
{
  // The stream state reads the body as sent upstream, which for Gemini is already in Gemini
  // shape (functionDeclarations, wrapped in `request` for Antigravity), under the sent names.
  const sentTools = buildGeminiTools([
    ...clientTools,
    { type: "function", function: { name: "mcp__srv__list" } },
  ]) as Rec[];
  const sentNames = sentTools[0].functionDeclarations.map((d: Rec) => d.name);
  const mcpSent = sentNames.find((n: string) => n !== "mcp__srv__list" && n.includes("srv"));
  for (const [label, body] of [
    ["Gemini", { contents: [], tools: sentTools }],
    ["Antigravity", { project: "p", request: { contents: [], tools: sentTools } }],
  ] as const) {
    const sentMap = extractToolSchemaMap(body);
    check(
      `${label}-shaped body: no client schemas in the shared map`,
      sentMap?.size === 0,
      String(sentMap?.size)
    );
    const explain = { reason: "because" };
    check(
      `${label}-shaped body: injected reason dropped, a declared reason kept`,
      same(stripGeminiPlaceholderArgs("TaskList", { reason: "x" }, sentMap), {}) &&
        same(stripGeminiPlaceholderArgs("NoParams", { reason: "x" }, sentMap), {}) &&
        stripGeminiPlaceholderArgs("Explain", explain, sentMap) === explain &&
        same(
          stripGeminiPlaceholderArgs("Deep", { path: "/a", options: { reason: "x" } }, sentMap),
          { path: "/a", options: {} }
        )
    );
    check(
      `${label}-shaped body: a renamed tool is found by the name Gemini answered with`,
      typeof mcpSent === "string" &&
        same(stripGeminiPlaceholderArgs("mcp__srv__list", { reason: "x" }, sentMap, mcpSent), {}),
      String(mcpSent)
    );
  }
}
check(
  "a tool name in another case still finds its schema",
  same(stripGeminiPlaceholderArgs("tasklist", { reason: "x" }, schemas), {})
);
{
  const args = { reason: "because" };
  check(
    "a reason the client declared is kept (same object)",
    stripGeminiPlaceholderArgs("Explain", args, schemas) === args
  );
}
{
  const args = {
    path: "/a",
    reason: "top-level reason is not injected here",
    options: { reason: "nested inject" },
    items: [{ reason: "in array" }, { reason: "second" }],
  };
  const out = stripGeminiPlaceholderArgs("Deep", args, schemas) as Rec;
  check(
    "nested empty objects and array items lose only their injected reason",
    same(out, {
      path: "/a",
      reason: "top-level reason is not injected here",
      options: {},
      items: [{}, {}],
    }),
    JSON.stringify(out)
  );
  check(
    "the model's arguments object is not changed in place",
    args.options.reason === "nested inject" && args.items[0].reason === "in array"
  );
}
{
  const args = { reason: "x" };
  check(
    "an unknown tool or no schemas: arguments untouched",
    stripGeminiPlaceholderArgs("Other", args, schemas) === args &&
      stripGeminiPlaceholderArgs("TaskList", args, null) === args
  );
  check(
    "non-object arguments pass through",
    stripGeminiPlaceholderArgs("TaskList", "str", schemas) === "str" &&
      stripGeminiPlaceholderArgs("TaskList", null, schemas) === null
  );
  const proto = JSON.parse('{"__proto__": {"polluted": true}, "reason": "x"}');
  const out = stripGeminiPlaceholderArgs("TaskList", proto, schemas) as Rec;
  check(
    "a __proto__ key in model output does not reach the prototype",
    ({} as Rec).polluted === undefined && !("reason" in out)
  );
}
{
  // Deep model output against a recursive-looking schema stays bounded.
  let deep: Rec = { reason: "x" };
  for (let i = 0; i < 5000; i++) deep = { options: deep };
  let ok = true;
  try {
    stripGeminiPlaceholderArgs("Deep", deep, schemas);
  } catch {
    ok = false;
  }
  check("very deep arguments do not throw", ok);
}

const functionCallChunk = (name: string, args: Rec) => ({
  response: {
    candidates: [
      {
        content: { role: "model", parts: [{ functionCall: { name, args } }] },
        finishReason: "STOP",
      },
    ],
  },
});
{
  const state: Rec = { ...initState(FORMATS.OPENAI), toolSchemas: schemas };
  const out = flat(geminiToOpenAIResponse(functionCallChunk("TaskList", { reason: "r" }), state));
  const call = out
    .flatMap((c) => c.choices?.[0]?.delta?.tool_calls ?? [])
    .find((tc: Rec) => tc.function?.name === "TaskList");
  check(
    "streamed to a Chat client: arguments are {}",
    call?.function?.arguments === "{}",
    JSON.stringify(call)
  );
}
{
  const claudeSchemas = extractToolSchemaMap({
    tools: [{ name: "CronList", input_schema: { type: "object", properties: {} } }],
  });
  check("Claude-shaped tools give their input_schema", claudeSchemas?.has("CronList") === true);
  const state: Rec = { ...initState(FORMATS.CLAUDE), toolSchemas: claudeSchemas };
  const events = flat(
    geminiToClaudeResponse(functionCallChunk("CronList", { reason: "r" }), state)
  );
  const delta = events.find((e) => e.delta?.type === "input_json_delta");
  check(
    "streamed to a Claude client: tool input is {}",
    delta?.delta?.partial_json === "{}",
    JSON.stringify(delta)
  );
}
{
  const body = {
    candidates: [
      {
        content: {
          role: "model",
          parts: [{ functionCall: { name: "TaskList", args: { reason: "r" } } }],
        },
        finishReason: "STOP",
      },
    ],
  };
  const out = translateNonStreamingResponse(
    body,
    FORMATS.GEMINI,
    FORMATS.OPENAI,
    null,
    schemas
  ) as Rec;
  const call = out.choices?.[0]?.message?.tool_calls?.[0];
  check("not streamed: arguments are {}", call?.function?.arguments === "{}", JSON.stringify(call));
}
{
  // A parameter-less tool end to end: streamed to Chat and Claude clients, and not streamed.
  const noParamTools = [{ type: "function", function: { name: "get_time" } }];
  const chatState: Rec = {
    ...initState(FORMATS.OPENAI),
    toolSchemas: extractToolSchemaMap({ tools: noParamTools }),
  };
  const chatCall = flat(
    geminiToOpenAIResponse(functionCallChunk("get_time", { reason: "r" }), chatState)
  )
    .flatMap((c) => c.choices?.[0]?.delta?.tool_calls ?? [])
    .find((tc: Rec) => tc.function?.name === "get_time");
  check(
    "parameter-less tool streamed to a Chat client: arguments are {}",
    chatCall?.function?.arguments === "{}",
    JSON.stringify(chatCall)
  );
  const claudeState: Rec = {
    ...initState(FORMATS.CLAUDE),
    toolSchemas: extractToolSchemaMap({ tools: [{ name: "get_time" }] }),
  };
  const claudeDelta = flat(
    geminiToClaudeResponse(functionCallChunk("get_time", { reason: "r" }), claudeState)
  ).find((e) => e.delta?.type === "input_json_delta");
  check(
    "parameter-less tool streamed to a Claude client: tool input is {}",
    claudeDelta?.delta?.partial_json === "{}",
    JSON.stringify(claudeDelta)
  );
  const sentBody = { contents: [], tools: buildGeminiTools(noParamTools) };
  const sentState: Rec = {
    ...initState(FORMATS.CLAUDE),
    toolSchemas: extractToolSchemaMap(sentBody),
  };
  const sentDelta = flat(
    geminiToClaudeResponse(functionCallChunk("get_time", { reason: "r" }), sentState)
  ).find((e) => e.delta?.type === "input_json_delta");
  check(
    "parameter-less tool, state from the Gemini body as sent: Claude tool input is {}",
    sentDelta?.delta?.partial_json === "{}",
    JSON.stringify(sentDelta)
  );
  const answer = {
    candidates: [
      {
        content: {
          role: "model",
          parts: [{ functionCall: { name: "get_time", args: { reason: "r" } } }],
        },
        finishReason: "STOP",
      },
    ],
  };
  for (const [label, map] of [
    ["client body", extractToolSchemaMap({ tools: noParamTools })],
    ["Gemini body as sent", extractToolSchemaMap(sentBody)],
  ] as const) {
    const out = translateNonStreamingResponse(
      structuredClone(answer),
      FORMATS.GEMINI,
      FORMATS.OPENAI,
      null,
      map
    ) as Rec;
    const call = out.choices?.[0]?.message?.tool_calls?.[0];
    check(
      `parameter-less tool not streamed (${label}): arguments are {}`,
      call?.function?.arguments === "{}",
      JSON.stringify(call)
    );
  }
}
{
  // Cost per call: the cleaned schema is built once per client schema object.
  const t0 = performance.now();
  for (let i = 0; i < 10000; i++) stripGeminiPlaceholderArgs("Deep", { path: "/x" }, schemas);
  const perCall = ((performance.now() - t0) / 10000) * 1000;
  write(`INFO  strip per tool call: ${perCall.toFixed(2)} us`);
  check("strip per tool call stays small", perCall < 50, `${perCall.toFixed(2)} us`);
}

write(failed === 0 ? "PASS  all gemini answer checks" : `FAIL  ${failed} gemini answer checks`);
process.exit(failed === 0 ? 0 : 1);
