// Claude-bound and Claude-source requests: MIME-wrapped base64 images and files reach Claude as
// base64 blocks, `strict` tools and OpenAI `allowed_tools` carry over, the opt-in 1h TTL for the
// conversation tail, and mid-array Claude system turns demoted in place for providers that take
// a system message only first. No network.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-b-claude-request.mts
import { openaiToClaudeRequest } from "../../open-sse/translator/request/openai-to-claude.ts";
import { claudeToOpenAIRequest } from "../../open-sse/translator/request/claude-to-openai.ts";
import { openaiToOpenAIResponsesRequest } from "../../open-sse/translator/request/openai-responses.ts";
import {
  CLAUDE_CACHE_TAIL_TTL_1H_ENV,
  createClaudeTailCacheControl,
  ensurePassthroughCacheBreakpoints,
  prepareClaudeRequest,
} from "../../open-sse/translator/helpers/claudeHelper.ts";
import { parseBase64DataUrl } from "../../open-sse/translator/helpers/dataUrl.ts";
import { demoteMidSystemMessages } from "../../open-sse/translator/helpers/strictSystemHoist.ts";
import { translateRequest } from "../../open-sse/translator/index.ts";
import { FORMATS } from "../../open-sse/translator/formats.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
type Rec = Record<string, any>;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const toClaude = (body: Rec, credentials: Rec | null = null) =>
  openaiToClaudeRequest("claude-sonnet-4-6", body, false, credentials as any) as Rec;

// --- MIME-wrapped base64 ------------------------------------------------------------------------
{
  const wrapped = "iVBORw0KGgo\r\nAAAANSUhEUg\nAAAAEAAAAB\n";
  check(
    "wrapped base64: line breaks removed",
    same(parseBase64DataUrl(`data:image/png;base64,${wrapped}`), {
      mediaType: "image/png",
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
    })
  );
  const plain = "data:image/png;base64,AAAA";
  check(
    "one-line base64 unchanged",
    same(parseBase64DataUrl(plain), { mediaType: "image/png", data: "AAAA" })
  );
  check("not base64 -> null", parseBase64DataUrl("data:text/plain,hello") === null);
  check("https URL -> null", parseBase64DataUrl("https://x/y.png") === null);
  check("empty data -> null", parseBase64DataUrl("data:image/png;base64,") === null);
  check("only whitespace data -> null", parseBase64DataUrl("data:image/png;base64,\n \n") === null);
  check("no media type -> null", parseBase64DataUrl("data:;base64,AAAA") === null);
  check(
    "a parameter before base64 -> null (as before)",
    parseBase64DataUrl("data:image/png;charset=x;base64,AAAA") === null
  );
  check("non-string -> null", parseBase64DataUrl(null) === null && parseBase64DataUrl(5) === null);

  const out = toClaude({
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image_url", image_url: { url: `data:image/png;base64,${wrapped}` } },
          { type: "image", image: `data:image/jpeg;base64,${wrapped}` },
          {
            type: "file",
            file: { filename: "a.pdf", file_data: `data:application/pdf;base64,${wrapped}` },
          },
        ],
      },
    ],
  });
  const blocks = out.messages[0].content as Rec[];
  const sources = blocks.filter((b) => b.source).map((b) => [b.type, b.source.type, b.source.data]);
  check(
    "image_url, AI SDK image and PDF file all go as base64 without line breaks",
    same(sources, [
      ["image", "base64", "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB"],
      ["image", "base64", "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB"],
      ["document", "base64", "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB"],
    ]),
    JSON.stringify(sources)
  );
  const resp = openaiToOpenAIResponsesRequest(
    "gpt-5",
    {
      messages: [
        { role: "user", content: [{ type: "image", image: `data:image/png;base64,${wrapped}` }] },
      ],
    },
    false,
    null
  ) as Rec;
  const part = resp.input?.[0]?.content?.[0];
  check(
    "Responses: a wrapped AI SDK image part becomes input_image with clean data",
    part?.type === "input_image" &&
      part.image_url === "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
    JSON.stringify(part)
  );
  const big = "A".repeat(76) + "\n";
  const url = `data:image/png;base64,${big.repeat(130_000)}`; // about 10 MB
  const t0 = performance.now();
  const parsed = parseBase64DataUrl(url);
  const ms = performance.now() - t0;
  write(`INFO  10 MB wrapped image: ${ms.toFixed(1)} ms`);
  check("10 MB wrapped image parses quickly", parsed?.data.length === 76 * 130_000 && ms < 500);
}

// --- strict tools and allowed_tools --------------------------------------------------------------
const fn = (name: string, extra: Rec = {}) => ({
  type: "function",
  function: { name, description: name, parameters: { type: "object", properties: {} }, ...extra },
});
const messages = [{ role: "user", content: "hi" }];
{
  const out = toClaude({
    messages,
    tools: [fn("a", { strict: true }), fn("b", { strict: false }), fn("c")],
  });
  check(
    "OpenAI -> Claude: strict true kept, false and missing left out",
    out.tools[0].strict === true && !("strict" in out.tools[1]) && !("strict" in out.tools[2]),
    JSON.stringify(out.tools.map((t: Rec) => t.strict))
  );
  const strictOk = { type: "object", properties: {}, additionalProperties: false };
  const back = claudeToOpenAIRequest(
    "gpt-5",
    {
      messages,
      tools: [
        { name: "a", input_schema: strictOk, strict: true },
        { name: "b", input_schema: strictOk },
      ],
    },
    false
  ) as Rec;
  check(
    "Claude -> OpenAI: strict true kept on function, missing left out",
    back.tools[0].function.strict === true && !("strict" in back.tools[1].function)
  );
}
{
  // OpenAI's strict mode refuses (400) a schema with an optional property or without
  // additionalProperties:false at every object level; Anthropic's strict accepts them. Such a
  // tool goes without the flag, so the request still works.
  const nested = (inner: Rec) => ({
    type: "object",
    properties: { q: { type: "string" }, opts: inner },
    required: ["q", "opts"],
    additionalProperties: false,
  });
  const goodInner = {
    type: "object",
    properties: { n: { type: ["integer", "null"] } },
    required: ["n"],
    additionalProperties: false,
  };
  const cases: Array<[string, unknown, boolean]> = [
    ["all required, closed objects", nested(goodInner), true],
    [
      "an optional property",
      {
        type: "object",
        properties: { q: { type: "string" }, limit: { type: "integer" } },
        required: ["q"],
        additionalProperties: false,
      },
      false,
    ],
    ["no additionalProperties:false at the root", { type: "object", properties: {} }, false],
    ["no input_schema at all", undefined, false],
    ["a nested object left open", nested({ ...goodInner, additionalProperties: true }), false],
    ["a nested optional property", nested({ ...goodInner, required: [] }), false],
    [
      "array items checked",
      nested({ type: "array", items: { ...goodInner, required: [] } }),
      false,
    ],
    ["anyOf branches checked", nested({ anyOf: [goodInner, { type: "null" }] }), true],
    ["oneOf is refused by strict mode", nested({ oneOf: [goodInner, { type: "null" }] }), false],
    [
      "$defs checked",
      { ...nested(goodInner), $defs: { x: { type: "object", properties: { a: {} } } } },
      false,
    ],
  ];
  for (const [label, schema, keep] of cases) {
    const out = claudeToOpenAIRequest(
      "gpt-5",
      { messages, tools: [{ name: "t", input_schema: schema, strict: true }] },
      false
    ) as Rec;
    const fnOut = out.tools[0].function;
    check(
      `Claude -> OpenAI strict, ${label}: ${keep ? "kept" : "left out"}`,
      keep ? fnOut.strict === true : !("strict" in fnOut),
      JSON.stringify(fnOut.strict)
    );
  }
  let deep: Rec = goodInner;
  for (let i = 0; i < 200; i++) deep = nested(deep);
  let threw = false;
  let deepOut: Rec = {};
  try {
    deepOut = claudeToOpenAIRequest(
      "gpt-5",
      { messages, tools: [{ name: "t", input_schema: deep, strict: true }] },
      false
    ) as Rec;
  } catch {
    threw = true;
  }
  check(
    "Claude -> OpenAI strict, a very deep schema: no throw, flag left out",
    !threw && !("strict" in deepOut.tools[0].function)
  );
}
{
  const tools = [fn("read"), fn("write"), fn("ls")];
  const chatShape = (mode: string, names: string[]) => ({
    type: "allowed_tools",
    allowed_tools: { mode, tools: names.map((n) => ({ type: "function", function: { name: n } })) },
  });
  const auto = toClaude({
    messages,
    tools,
    tool_choice: chatShape("auto", ["read", "ls"]),
    _disableToolPrefix: true,
  });
  check(
    "allowed_tools auto: tools narrowed, tool_choice auto",
    same(
      auto.tools.map((t: Rec) => t.name),
      ["read", "ls"]
    ) && same(auto.tool_choice, { type: "auto" }),
    JSON.stringify({ t: auto.tools.map((t: Rec) => t.name), c: auto.tool_choice })
  );
  check(
    "allowed_tools: the cache breakpoint sits on the last kept tool",
    auto.tools[1].cache_control?.ttl === "1h" && !auto.tools[0].cache_control
  );
  const one = toClaude({
    messages,
    tools,
    tool_choice: chatShape("required", ["write"]),
    _disableToolPrefix: true,
  });
  check(
    "allowed_tools required with one tool: forced by name",
    same(one.tool_choice, { type: "tool", name: "write" }) && one.tools.length === 1
  );
  const two = toClaude({
    messages,
    tools,
    tool_choice: {
      type: "allowed_tools",
      mode: "required",
      tools: [
        { type: "function", name: "read" },
        { type: "function", name: "ls" },
      ],
    },
  });
  check(
    "allowed_tools Responses shape, required with two tools: any",
    two.tool_choice?.type === "any" && two.tools.length === 2,
    JSON.stringify(two.tool_choice)
  );
  const none = toClaude({ messages, tools, tool_choice: chatShape("required", ["nope"]) });
  check(
    "allowed_tools naming no declared tool: all tools kept",
    none.tools.length === 3 && none.tool_choice?.type === "any"
  );
  const prefixed = toClaude(
    { messages, tools, tool_choice: chatShape("required", ["write"]) },
    { _provider: "claude" }
  );
  const wire = prefixed.tools.map((t: Rec) => t.name);
  check(
    "with the OAuth tool prefix the forced name is the declared (prefixed) one",
    wire.length === 1 && prefixed.tool_choice?.name === wire[0],
    JSON.stringify({ wire, c: prefixed.tool_choice })
  );
  const noTools = toClaude({ messages, tool_choice: chatShape("auto", ["read"]) });
  check("allowed_tools without tools: no tool_choice", !("tool_choice" in noTools));
  const parallel = toClaude({
    messages,
    tools,
    tool_choice: chatShape("auto", ["read"]),
    parallel_tool_calls: false,
  });
  check(
    "allowed_tools + parallel_tool_calls false: disable_parallel_tool_use kept",
    parallel.tool_choice?.disable_parallel_tool_use === true &&
      parallel.tool_choice?.type === "auto"
  );
  // Anthropic answers 400 to a forced tool choice with thinking on, so a forced choice drops
  // thinking. allowed_tools in mode "required" is a forced choice too; in mode "auto" it is not.
  const thinking = (toolChoice: unknown, withTools = true) =>
    toClaude({
      messages,
      ...(withTools ? { tools } : {}),
      tool_choice: toolChoice,
      reasoning_effort: "high",
      _disableToolPrefix: true,
    });
  const plain = thinking(undefined);
  check(
    "reasoning_effort high without a tool choice: thinking on (baseline)",
    !!plain.thinking,
    JSON.stringify(plain.thinking)
  );
  const forcedOne = thinking(chatShape("required", ["write"]));
  check(
    "allowed_tools required, one tool: forced by name and no thinking",
    forcedOne.tool_choice?.type === "tool" && !("thinking" in forcedOne),
    JSON.stringify({ c: forcedOne.tool_choice, t: forcedOne.thinking })
  );
  const forcedAny = thinking(chatShape("required", ["read", "ls"]));
  check(
    "allowed_tools required, two tools: any and no thinking",
    forcedAny.tool_choice?.type === "any" && !("thinking" in forcedAny),
    JSON.stringify({ c: forcedAny.tool_choice, t: forcedAny.thinking })
  );
  const autoThinking = thinking(chatShape("auto", ["read"]));
  check(
    "allowed_tools auto: thinking kept",
    autoThinking.tool_choice?.type === "auto" && !!autoThinking.thinking,
    JSON.stringify({ c: autoThinking.tool_choice, t: autoThinking.thinking })
  );
  const noToolsThinking = thinking(chatShape("required", ["read"]), false);
  check(
    "allowed_tools required without tools: no tool_choice, thinking kept",
    !("tool_choice" in noToolsThinking) && !!noToolsThinking.thinking,
    JSON.stringify({ c: noToolsThinking.tool_choice, t: noToolsThinking.thinking })
  );
}

// --- opt-in 1h TTL on the conversation tail ------------------------------------------------------
const convo = () => ({
  model: "claude-sonnet-4-6",
  max_tokens: 100,
  system: [{ type: "text", text: "sys" }],
  messages: [
    { role: "user", content: [{ type: "text", text: "one" }] },
    { role: "assistant", content: [{ type: "text", text: "two" }] },
    { role: "user", content: [{ type: "text", text: "three" }] },
  ],
});
const tailTtls = (body: Rec) =>
  (body.messages as Rec[]).flatMap((m) =>
    Array.isArray(m.content)
      ? m.content.filter((b: Rec) => b.cache_control).map((b: Rec) => b.cache_control.ttl ?? "5m")
      : []
  );
{
  delete process.env[CLAUDE_CACHE_TAIL_TTL_1H_ENV];
  check(
    "default: the tail marker has no ttl (5m)",
    same(createClaudeTailCacheControl("claude"), { type: "ephemeral" })
  );
  const off = prepareClaudeRequest(convo() as any, "claude") as Rec;
  check(
    "default: tail markers stay 5m",
    tailTtls(off).length > 0 && tailTtls(off).every((t) => t === "5m"),
    JSON.stringify(tailTtls(off))
  );
  for (const v of ["true", "1", "yes", " TRUE "]) {
    process.env[CLAUDE_CACHE_TAIL_TTL_1H_ENV] = v;
    if (createClaudeTailCacheControl("claude").ttl !== "1h")
      check(`flag value ${JSON.stringify(v)} turns it on`, false);
  }
  process.env[CLAUDE_CACHE_TAIL_TTL_1H_ENV] = "false";
  check("flag false: off", createClaudeTailCacheControl("claude").ttl === undefined);
  process.env[CLAUDE_CACHE_TAIL_TTL_1H_ENV] = "true";
  const on = prepareClaudeRequest(convo() as any, "claude") as Rec;
  check(
    "on: tail markers are 1h",
    tailTtls(on).length > 0 && tailTtls(on).every((t) => t === "1h"),
    JSON.stringify(tailTtls(on))
  );
  check("on: Vertex keeps 5m", createClaudeTailCacheControl("vertex").ttl === undefined);
  const pass = convo();
  delete (pass.system[0] as Rec).cache_control;
  ensurePassthroughCacheBreakpoints(pass as Rec, "claude");
  check(
    "on: passthrough breakpoints on the tail are 1h",
    tailTtls(pass).every((t) => t === "1h") && tailTtls(pass).length > 0
  );
  const viaOpenAI = toClaude({
    messages: [
      { role: "user", content: "a" },
      { role: "assistant", content: "b" },
      { role: "user", content: "c" },
    ],
  });
  check(
    "on: the OpenAI -> Claude assistant marker is 1h",
    tailTtls(viaOpenAI).includes("1h"),
    JSON.stringify(tailTtls(viaOpenAI))
  );
  const client = convo();
  (client.messages[0].content[0] as Rec).cache_control = { type: "ephemeral" };
  const kept = prepareClaudeRequest(client as any, "claude", true) as Rec;
  check(
    "on: a client's own markers are not changed",
    same(kept.messages[0].content[0].cache_control, { type: "ephemeral" })
  );
  delete process.env[CLAUDE_CACHE_TAIL_TTL_1H_ENV];
}

// --- mid-array Claude system turns on a provider that takes system only first -----------------
{
  const msgs = [
    { role: "system", content: "top" },
    { role: "user", content: "u1" },
    { role: "system", content: "hook context" },
    { role: "assistant", content: "a1" },
  ];
  const out = demoteMidSystemMessages(msgs, "xiaomi-mimo");
  check(
    "strict provider: later system turns become user turns in place",
    same(
      out.map((m) => m.role),
      ["system", "user", "user", "assistant"]
    ) && out[2].content === "hook context"
  );
  check("the input array is not changed", msgs[2].role === "system");
  check("other providers: same array", demoteMidSystemMessages(msgs, "openai") === msgs);
  const body = {
    system: "you are helpful",
    messages: [
      { role: "user", content: "first" },
      { role: "assistant", content: "ok" },
      { role: "system", content: "late instruction" },
      { role: "user", content: "second" },
    ],
  };
  const tr = translateRequest(
    FORMATS.CLAUDE,
    FORMATS.OPENAI,
    "mimo-v2",
    body,
    false,
    null,
    "xiaomi-mimo"
  ) as Rec;
  const roles = (tr.messages as Rec[]).map(
    (m) => `${m.role}:${typeof m.content === "string" ? m.content : JSON.stringify(m.content)}`
  );
  check(
    "Claude -> strict provider: order kept, only index 0 is system",
    (tr.messages as Rec[]).filter((m, i) => i > 0 && m.role === "system").length === 0 &&
      roles.findIndex((r) => r.includes("late instruction")) >
        roles.findIndex((r) => r.includes("ok")),
    JSON.stringify(roles)
  );
  const other = translateRequest(
    FORMATS.CLAUDE,
    FORMATS.OPENAI,
    "gpt-5",
    body,
    false,
    null,
    "openai"
  ) as Rec;
  // Claude -> OpenAI turns every system turn after the first message into a user turn for every
  // provider but Kiro (many OpenAI-compatible servers refuse a later system turn), in place.
  const otherRoles = (other.messages as Rec[]).map(
    (m) => `${m.role}:${typeof m.content === "string" ? m.content : JSON.stringify(m.content)}`
  );
  check(
    "Claude -> other provider: the mid system turn becomes a user turn in place",
    (other.messages as Rec[]).filter((m, i) => i > 0 && m.role === "system").length === 0 &&
      otherRoles.findIndex((r) => r.startsWith("user:") && r.includes("late instruction")) >
        otherRoles.findIndex((r) => r.includes("ok")),
    JSON.stringify(otherRoles)
  );
  const openaiBody = {
    messages: [
      { role: "user", content: "x" },
      { role: "system", content: "mid" },
    ],
  };
  const hoisted = translateRequest(
    FORMATS.OPENAI,
    FORMATS.OPENAI,
    "mimo-v2",
    openaiBody,
    false,
    null,
    "xiaomi-mimo"
  ) as Rec;
  check(
    "OpenAI -> strict provider: still hoisted onto index 0 (unchanged)",
    hoisted.messages[0].role === "system" && hoisted.messages.length === 2
  );
}

write(failed === 0 ? "PASS  all claude request checks" : `FAIL  ${failed} claude request checks`);
process.exit(failed === 0 ? 0 : 1);
