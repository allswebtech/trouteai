// What 1.2.0 brought into the Claude -> OpenAI request step
// (open-sse/translator/request/claude-to-openai.ts), the session store
// (open-sse/services/sessionManager.ts) and the SSE event-prefix buffer
// (open-sse/utils/streamHelpers.ts), and that the step on to Kiro is unchanged by it:
// - thinking off becomes reasoning_effort "none" for every target, adaptive thinking the automatic
//   effort on OpenAI targets only; Kiro keeps its own effort rules;
// - structured output goes on as a json_schema response_format (strict only for a closed schema);
//   Kiro keeps its own shape;
// - TROUTEAI_SYSTEM_INSTRUCTION_APPEND, the GLM user turn, the 400 for nothing left to send;
// - Claude's server web search: native on Responses, grounding on Gemini only when it is the sole
//   tool, a plain function elsewhere;
// - a bare block object as content; the directive-effort hoist under its old import path;
// - TROUTEAI_SESSION_TTL_MIN (minutes; blank, NaN or <= 0 keep 15);
// - an `event:` name is kept for a data line even when the line itself is not forwarded.
// No network. Run from the repository root:
//   sh tests/checks/run.sh check-claude-openai-request-ports.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const { claudeToOpenAIRequest, hoistSystemDirectiveEffort } =
  await import("../../open-sse/translator/request/claude-to-openai.ts");
const helperHoist = (await import("../../open-sse/translator/helpers/claudeRequestParts.ts"))
  .hoistSystemDirectiveEffort;
const { createSSEEventPrefixBuffer } = await import("../../open-sse/utils/streamHelpers.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const json = (v: unknown) => JSON.stringify(v);
const KIRO = { _targetFormat: FORMATS.KIRO, _provider: "kiro" };
const OPENAI = { _targetFormat: FORMATS.OPENAI, _provider: "openai" };
const user = [{ role: "user", content: "hi" }];
const toOpenAI = (body: Record<string, unknown>, credentials: unknown = OPENAI) =>
  claudeToOpenAIRequest("m", { max_tokens: 100, messages: user, ...body }, true, credentials) as any;
const throws = (fn: () => unknown) => {
  try {
    fn();
    return null;
  } catch (e) {
    return e as any;
  }
};

// ── Reasoning effort ──
check(
  'thinking off -> reasoning_effort "none" on an OpenAI target',
  toOpenAI({ thinking: { type: "disabled" } }).reasoning_effort === "none"
);
check(
  'thinking off -> "none" for Kiro too (as before)',
  toOpenAI({ thinking: { type: "disabled" } }, KIRO).reasoning_effort === "none"
);
check(
  'a client reasoning_effort "none" stays "none"',
  toOpenAI({ reasoning_effort: " NONE " }).reasoning_effort === "none"
);
check(
  "adaptive thinking on an OpenAI target -> the automatic effort",
  toOpenAI({ thinking: { type: "adaptive" } }).reasoning_effort === "auto"
);
check(
  "adaptive thinking on Responses too",
  toOpenAI({ thinking: { type: "adaptive" } }, { _targetFormat: FORMATS.OPENAI_RESPONSES })
    .reasoning_effort === "auto"
);
check(
  "adaptive thinking for Kiro: no automatic effort (Kiro's own rules)",
  toOpenAI({ thinking: { type: "adaptive" } }, KIRO).reasoning_effort === undefined
);
check(
  "adaptive thinking for another target (Gemini): no effort",
  toOpenAI({ thinking: { type: "adaptive" } }, { _targetFormat: FORMATS.GEMINI })
    .reasoning_effort === undefined
);
check(
  "a named effort wins over thinking off on other targets",
  toOpenAI({ thinking: { type: "disabled" }, output_config: { effort: "high" } })
    .reasoning_effort === "high"
);
check(
  "an enabled budget of 0 leaves the effort unset, even with reasoning_effort none",
  toOpenAI({ thinking: { type: "enabled", budget_tokens: 0 }, reasoning_effort: "none" })
    .reasoning_effort === undefined
);
check(
  "no thinking field, no credentials: no effort",
  toOpenAI({}, null).reasoning_effort === undefined
);

// ── Structured output ──
const closed = {
  type: "object",
  properties: { a: { type: "string" } },
  required: ["a"],
  additionalProperties: false,
};
const open = { type: "object", properties: { a: { type: "string" }, b: { type: "number" } } };
const so = (schema: unknown, creds: unknown = OPENAI, key = "output_config") =>
  toOpenAI(
    key === "output_config"
      ? { output_config: { format: { type: "json_schema", schema } } }
      : { output_format: { type: "json_schema", schema } },
    creds
  ).response_format;
check(
  "a closed schema goes on strict",
  json(so(closed)) ===
    json({
      type: "json_schema",
      json_schema: { name: "structured_output", schema: closed, strict: true },
    })
);
check("an open schema goes on non-strict", so(open)?.json_schema?.strict === false);
check("the older output_format field is read too", so(closed, OPENAI, "x")?.json_schema?.strict);
check(
  "Kiro keeps its own response_format (name response, no strict)",
  json(so(closed, KIRO)) ===
    json({ type: "json_schema", json_schema: { name: "response", schema: closed } })
);
check(
  "a malformed format (schema not an object) sends no response_format",
  toOpenAI({ output_config: { format: { type: "json_schema", schema: "x" } } }).response_format ===
    undefined
);

// ── System instruction append ──
const ENV = "TROUTEAI_SYSTEM_INSTRUCTION_APPEND";
process.env[ENV] = "  Answer in English.  ";
const sys1 = toOpenAI({ system: "Be brief." }).messages[0];
check(
  "the append goes after a string system prompt",
  sys1.role === "system" && sys1.content === "Be brief.\n\nAnswer in English."
);
const sys2 = toOpenAI({}).messages;
check(
  "no system prompt: the append becomes the first message",
  sys2[0].role === "system" && sys2[0].content === "Answer in English." && sys2[1].role === "user"
);
const sys3 = toOpenAI(
  { system: [{ type: "text", text: "Rules", cache_control: { type: "ephemeral" } }] },
  { ...OPENAI, _preserveCacheControl: true }
).messages[0];
check(
  "a block system prompt (cache markers kept) gets a text part at the end",
  Array.isArray(sys3.content) &&
    sys3.content.length === 2 &&
    sys3.content[1].text === "Answer in English." &&
    sys3.content[0].cache_control?.type === "ephemeral"
);
process.env[ENV] = "   ";
check(
  "a blank value changes nothing",
  json(toOpenAI({ system: "Be brief." }).messages[0]) ===
    json({ role: "system", content: "Be brief." })
);
delete process.env[ENV];
check(
  "unset changes nothing",
  json(toOpenAI({ system: "Be brief." }).messages[0]) ===
    json({ role: "system", content: "Be brief." })
);

// ── A user turn for GLM-family upstreams, nothing left to send ──
const toolOnly = [
  { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
];
const glm = toOpenAI({ messages: toolOnly }, { ...OPENAI, _ensureUserTurn: true }).messages;
check(
  "_ensureUserTurn: a request with no user turn gets one at the end",
  json(glm.at(-1)) === json({ role: "user", content: "(continue)" }) &&
    glm.filter((m: any) => m.role === "user").length === 1
);
check(
  "without the flag nothing is added",
  !toOpenAI({ messages: toolOnly }).messages.some((m: any) => m.role === "user")
);
check(
  "_ensureUserTurn with a user turn already there: nothing is added",
  toOpenAI({}, { ...OPENAI, _ensureUserTurn: true }).messages.length === 1
);
const empty = throws(() => toOpenAI({ messages: [] }));
check(
  "no message at all: a 400 invalid_request_error",
  empty?.statusCode === 400 && empty?.errorType === "invalid_request_error"
);
const orphan = throws(() =>
  toOpenAI({
    messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "r" }] }],
  })
);
check(
  "one lone tool_result whose tool_use is not in the request: the same 400",
  orphan?.statusCode === 400 && /tool_result needs the tool_use/.test(orphan?.message)
);
check(
  "not for the step on to Kiro: it builds its own history, as its direct path does",
  !throws(() => toOpenAI({ messages: [] }, KIRO))
);
check(
  "a system prompt with no messages is still sent",
  !throws(() => toOpenAI({ system: "s", messages: [] }))
);
check(
  "a body without a messages array is not refused here",
  !throws(() => claudeToOpenAIRequest("m", { max_tokens: 10 }, false, OPENAI))
);

// ── Claude's server web search ──
const ws = { type: "web_search_20250305", name: "web_search", max_uses: 3 };
const read = { name: "Read", description: "r", input_schema: { type: "object", properties: {} } };
const toolsFor = (tools: unknown[], target: string) =>
  toOpenAI({ tools }, { _targetFormat: target }).tools;
check(
  "Gemini, the server tool alone: native web search (grounding)",
  json(toolsFor([ws], FORMATS.GEMINI)) === json([{ type: "web_search" }])
);
check(
  "Antigravity, the server tool alone: the same",
  json(toolsFor([ws], FORMATS.ANTIGRAVITY)) === json([{ type: "web_search" }])
);
const mixed = toolsFor([ws, read], FORMATS.GEMINI);
check(
  "Gemini, server tool with functions: the server tool is dropped, the functions stay",
  mixed.length === 1 && mixed[0].function?.name === "Read"
);
check(
  "Responses: native web search, with the domain filters",
  json(toolsFor([{ ...ws, allowed_domains: [" a.com ", 3] }], FORMATS.OPENAI_RESPONSES)) ===
    json([{ type: "web_search", filters: { allowed_domains: ["a.com"] } }])
);
check(
  "OpenAI chat: a plain web_search function, as before",
  toolsFor([ws], FORMATS.OPENAI)[0].function?.name === "web_search"
);
check(
  "Kiro: a plain web_search function, as before",
  toOpenAI({ tools: [ws] }, KIRO).tools[0].function?.name === "web_search"
);
check(
  'tool_choice web_search on Responses is the native tool, elsewhere a function',
  json(
    toOpenAI(
      { tools: [ws], tool_choice: { type: "tool", name: "web_search" } },
      { _targetFormat: FORMATS.OPENAI_RESPONSES }
    ).tool_choice
  ) === json({ type: "web_search" }) &&
    toOpenAI({ tools: [ws], tool_choice: { type: "tool", name: "web_search" } }).tool_choice
      .function?.name === "web_search"
);

// ── Content shapes and the hoist ──
const bare = toOpenAI({ messages: [{ role: "user", content: { type: "text", text: "one" } }] });
check(
  "a bare block object as content is that one block",
  json(bare.messages) === json([{ role: "user", content: "one" }])
);
check(
  "on to Kiro a bare block object turn is left out, as before (both Kiro paths agree)",
  toOpenAI({ messages: [{ role: "user", content: { type: "text", text: "one" } }] }, KIRO)
    .messages.length === 0
);
check(
  "a bare object that is no known block does not throw",
  !throws(() => toOpenAI({ messages: [{ role: "user", content: { foo: 1 } }, ...user] }))
);
check(
  "the directive-effort hoist under the translator's import path is the helper's",
  hoistSystemDirectiveEffort === helperHoist
);
const huge = "x".repeat(2_000_000);
check(
  "a 2 MB text turn passes through unchanged",
  toOpenAI({ messages: [{ role: "user", content: [{ type: "text", text: huge }] }] }).messages[0]
    .content === huge
);

// ── Session TTL ──
const SM = "../../open-sse/services/sessionManager.ts";
async function ttlCase(value: string | undefined, label: string) {
  if (value === undefined) delete process.env.TROUTEAI_SESSION_TTL_MIN;
  else process.env.TROUTEAI_SESSION_TTL_MIN = value;
  const m = await import(`${SM}?ttl=${encodeURIComponent(label)}`);
  const id = m.generateSessionId({ model: "m", messages: [{ role: "user", content: label }] });
  m.touchSession(id);
  const realNow = Date.now;
  const at = (ms: number) => {
    Date.now = () => realNow() + ms;
    try {
      return m.getSessionInfo(id) !== null;
    } finally {
      Date.now = realNow;
    }
  };
  return { at, done: () => m.clearSessions() };
}
const MIN = 60_000;
{
  const t = await ttlCase("2", "two");
  check("TTL 2 minutes: alive at 1.9 min, gone at 2.1 min", t.at(1.9 * MIN) && !t.at(2.1 * MIN));
  t.done();
}
for (const [value, label] of [
  [undefined, "unset"],
  ["", "blank"],
  ["abc", "nan"],
  ["0", "zero"],
  ["-5", "negative"],
] as const) {
  const t = await ttlCase(value, label);
  check(
    `TTL ${label}: the default 15 minutes (alive at 14, gone at 16)`,
    t.at(14 * MIN) && !t.at(16 * MIN)
  );
  t.done();
}
delete process.env.TROUTEAI_SESSION_TTL_MIN;

// ── SSE event prefix ──
const hidden = createSSEEventPrefixBuffer({ forwardEvent: false });
hidden.remember("event: content_block_future");
check(
  "an event: line that is not forwarded still names the next data line",
  hidden.eventType() === "content_block_future" && hidden.flush() === ""
);
hidden.remember("id: 7");
check("an id: line changes nothing", hidden.eventType() === "content_block_future");
hidden.clear();
check("clear() forgets the name", hidden.eventType() === "");
const shown = createSSEEventPrefixBuffer();
shown.remember("event: message_start");
check(
  "a forwarded event: line names the data line and prefixes it once",
  shown.eventType() === "message_start" &&
    shown.prefixData("data: {}\n\n", "data: {}") === "event: message_start\ndata: {}\n\n" &&
    shown.prefixData("data: {}\n\n", "data: {}") === "data: {}\n\n"
);

if (failed) process.exitCode = 1;
