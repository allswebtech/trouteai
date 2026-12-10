// Claude prompt cache and request details: cache breakpoints for a marker-less Claude
// passthrough, the final tool-result turn marked when the budget allows, a mid-conversation
// effort change honoured, tool-message cache markers moved off tool_result content, the
// Responses token field only for Responses targets, and Responses custom tools kept for
// OpenAI-compatible providers. No network.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-b-claude-cache.mts
import {
  ensurePassthroughCacheBreakpoints,
  prepareClaudeRequest,
} from "../../open-sse/translator/helpers/claudeHelper.ts";
import {
  claudeReasoningEffort,
  hoistSystemDirectiveEffort,
} from "../../open-sse/translator/helpers/claudeRequestParts.ts";
import { filterToOpenAIFormat } from "../../open-sse/translator/helpers/openaiHelper.ts";
import { translateRequest } from "../../open-sse/translator/index.ts";
import { FORMATS } from "../../open-sse/translator/formats.ts";
import { sanitizeChatRequestBody } from "../../open-sse/handlers/chatCore/sanitization.ts";
import { normalizeOpenAICompatibleTools } from "../../open-sse/handlers/chatCore/openAICompatibleTools.ts";
import { resolveRequestToolIdentity } from "../../open-sse/translator/response/openai-responses/requestToolIdentity.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
type Rec = Record<string, any>;
const markers = (b: Rec) => {
  const out: string[] = [];
  (b.tools ?? []).forEach(
    (t: Rec, i: number) => t.cache_control && out.push(`tool${i}:${t.cache_control.ttl ?? "5m"}`)
  );
  (Array.isArray(b.system) ? b.system : []).forEach(
    (s: Rec, i: number) => s.cache_control && out.push(`sys${i}:${s.cache_control.ttl ?? "5m"}`)
  );
  (b.messages ?? []).forEach(
    (m: Rec, i: number) =>
      Array.isArray(m.content) &&
      m.content.forEach(
        (c: Rec, j: number) =>
          c?.cache_control && out.push(`m${i}.${j}:${c.cache_control.ttl ?? "5m"}`)
      )
  );
  return out.join(" ");
};

// --- passthrough breakpoints ---------------------------------------------------------------------
{
  const body = () => ({
    system: "You are helpful.",
    tools: [
      { name: "a", input_schema: {} },
      { name: "b", input_schema: {}, defer_loading: true },
    ],
    messages: [
      { role: "user", content: "one" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "two" },
          { type: "thinking", thinking: "t", signature: "s" },
        ],
      },
      { role: "user", content: [{ type: "text", text: "three" }] },
    ],
  });
  const original = body();
  const snapshot = JSON.stringify(original);
  const copy: Rec = { ...original };
  const added = ensurePassthroughCacheBreakpoints(copy, "claude");
  check(
    "marker-less body gets breakpoints",
    added && markers(copy) === "tool0:1h sys0:1h m0.0:5m m1.0:5m",
    markers(copy)
  );
  check("caller's body untouched", JSON.stringify(original) === snapshot);
  // The Anthropic API key takes the same breakpoints (a decision: per-token billing makes the
  // saving real money from the third request within the hour), with every 1-hour entry before the
  // 5-minute ones as Anthropic requires, and at most 4; its connection settings can turn it off.
  const apiKey: Rec = { ...body() };
  check(
    "anthropic API key: the same breakpoints, 1h entries before 5m ones, at most 4",
    ensurePassthroughCacheBreakpoints(apiKey, "anthropic") &&
      markers(apiKey) === "tool0:1h sys0:1h m0.0:5m m1.0:5m",
    markers(apiKey)
  );
  check(
    "anthropic API key: a connection with prompt caching off is left as sent",
    ensurePassthroughCacheBreakpoints({ ...body() }, "anthropic", {
      supportsPromptCaching: false,
    }) === false
  );
  check("thinking block never marked", !copy.messages[1].content[1].cache_control);
  const own: Rec = {
    ...body(),
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: "x", cache_control: { type: "ephemeral" } }],
      },
    ],
  };
  const ownBefore = JSON.stringify(own);
  check(
    "client markers kept exactly",
    ensurePassthroughCacheBreakpoints(own, "claude") === false && JSON.stringify(own) === ownBefore
  );
  check(
    "third-party Claude-shape provider untouched",
    ensurePassthroughCacheBreakpoints({ ...body() }, "kimi-coding") === false
  );
  check(
    "connection opt-out respected",
    ensurePassthroughCacheBreakpoints({ ...body() }, "claude", { supportsPromptCaching: false }) ===
      false &&
      ensurePassthroughCacheBreakpoints({ ...body() }, "anthropic-compatible-x", {
        cacheControlPassthrough: "strip",
      }) === false
  );
  const blank: Rec = { messages: [{ role: "user", content: "  " }] };
  check(
    "nothing cacheable -> nothing added",
    ensurePassthroughCacheBreakpoints(blank, "anthropic") === false &&
      JSON.stringify(blank) === '{"messages":[{"role":"user","content":"  "}]}'
  );
  const arr: Rec = {
    system: [
      { type: "text", text: "a" },
      { type: "text", text: "" },
    ],
    messages: [],
  };
  ensurePassthroughCacheBreakpoints(arr, "claude");
  check(
    "blank system tail skipped",
    arr.system[0].cache_control?.ttl === "1h" && !arr.system[1].cache_control
  );
}

// --- final tool-result turn --------------------------------------------------------------------------
{
  const loop = (withSystem: boolean, withTools: boolean) => ({
    ...(withSystem ? { system: [{ type: "text", text: "sys" }] } : {}),
    ...(withTools ? { tools: [{ name: "f", input_schema: {} }] } : {}),
    messages: [
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "f", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "r1" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "f", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "r2" }] },
    ],
  });
  const roomy = prepareClaudeRequest(loop(false, true) as any, "claude") as Rec;
  check(
    "room in the budget -> final tool results marked",
    !!roomy.messages.at(-1).content.at(-1).cache_control,
    markers(roomy)
  );
  const full = prepareClaudeRequest(loop(true, true) as any, "claude") as Rec;
  check("never more than 4 breakpoints", markers(full).split(" ").length <= 4, markers(full));
  const other = prepareClaudeRequest(loop(false, true) as any, "kimi-coding") as Rec;
  check("no prompt caching -> no mark", !other.messages.at(-1).content.at(-1).cache_control);
  const preserved = prepareClaudeRequest(loop(false, false) as any, "claude", true) as Rec;
  check(
    "client-managed markers mode: nothing added",
    markers(preserved) === "" || !preserved.messages.at(-1).content.at(-1).cache_control
  );
}

// --- mid-conversation effort ---------------------------------------------------------------------
{
  const body = () => ({
    model: "claude-x",
    max_tokens: 100,
    output_config: { effort: "low" },
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
      { role: "system", content: "effort changed", output_config: { effort: "high" } },
      { role: "user", content: "again" },
    ],
  });
  check("directive effort wins in the helper", claudeReasoningEffort(body(), false) === "high");
  const hoisted = hoistSystemDirectiveEffort(body()) as Rec;
  check(
    "hoist moves it to the top level",
    hoisted.output_config.effort === "high" &&
      hoisted.messages[2].output_config.effort === undefined
  );
  const noDirective = {
    output_config: { effort: "low" },
    messages: [{ role: "user", content: "x" }],
  };
  check("no directive -> body unchanged", hoistSystemDirectiveEffort(noDirective) === noDirective);
  const out = translateRequest(
    FORMATS.CLAUDE,
    FORMATS.OPENAI,
    "gpt-5",
    body(),
    false,
    null,
    "openai"
  ) as Rec;
  check(
    "Claude -> OpenAI uses the latest effort",
    out.reasoning_effort === "high",
    String(out.reasoning_effort)
  );
  const forced = {
    ...body(),
    _trouteaiReasoningRule: { id: "r", effortMode: "force", targetEffort: "medium" },
  };
  const outForced = translateRequest(
    FORMATS.CLAUDE,
    FORMATS.OPENAI,
    "gpt-5",
    forced,
    false,
    null,
    "openai"
  ) as Rec;
  check(
    "a forced rule still wins over the directive",
    outForced.reasoning_effort === "medium",
    String(outForced.reasoning_effort)
  );
  const def = {
    ...body(),
    _trouteaiReasoningRule: { id: "r", effortMode: "default", targetEffort: "medium" },
  };
  const outDefault = translateRequest(
    FORMATS.CLAUDE,
    FORMATS.OPENAI,
    "gpt-5",
    def,
    false,
    null,
    "openai"
  ) as Rec;
  check(
    "a default rule does not override the directive",
    outDefault.reasoning_effort === "high",
    String(outDefault.reasoning_effort)
  );
}

// --- tool message cache_control -------------------------------------------------------------------
{
  const body = () => ({
    messages: [
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c", type: "function", function: { name: "f", arguments: "{}" } }],
      },
      {
        role: "tool",
        tool_call_id: "c",
        content: [{ type: "text", text: "r", cache_control: { type: "ephemeral" } }],
      },
    ],
  });
  const kept = filterToOpenAIFormat(body(), { preserveCacheControl: true }) as Rec;
  check(
    "marker moved onto the tool message",
    kept.messages[1].cache_control?.type === "ephemeral" &&
      kept.messages[1].content[0].cache_control === undefined
  );
  const dropped = filterToOpenAIFormat(body(), {}) as Rec;
  check(
    "dropped when not preserving",
    dropped.messages[1].cache_control === undefined &&
      dropped.messages[1].content[0].cache_control === undefined
  );
  const plain = { messages: [{ role: "tool", tool_call_id: "c", content: "text" }] };
  const p = filterToOpenAIFormat(structuredClone(plain), { preserveCacheControl: true }) as Rec;
  check("string tool content untouched", JSON.stringify(p) === JSON.stringify(plain));
}

// --- token field and OpenAI-compatible tools --------------------------------------------------------
{
  const toChat = sanitizeChatRequestBody(
    { input: "x", max_output_tokens: 500 } as Rec,
    FORMATS.OPENAI_RESPONSES,
    FORMATS.CLAUDE
  ) as Rec;
  check(
    "Responses client to Claude: max_tokens",
    toChat.max_tokens === 500 && toChat.max_output_tokens === undefined
  );
  const toResp = sanitizeChatRequestBody(
    { messages: [], max_tokens: 300 } as Rec,
    FORMATS.OPENAI,
    FORMATS.OPENAI_RESPONSES
  ) as Rec;
  check(
    "Responses target: max_output_tokens",
    toResp.max_output_tokens === 300 && toResp.max_tokens === undefined
  );
  const respToResp = sanitizeChatRequestBody(
    { input: "x", max_output_tokens: 7 } as Rec,
    FORMATS.OPENAI_RESPONSES,
    FORMATS.OPENAI_RESPONSES
  ) as Rec;
  check("Responses to Responses unchanged", respToResp.max_output_tokens === 7);

  const tools = [
    { type: "custom", name: "apply_patch" },
    { type: "namespace", name: "mcp__x", tools: [{ name: "q" }] },
    { type: "function", name: "f" },
  ];
  const resp = normalizeOpenAICompatibleTools(tools, FORMATS.OPENAI_RESPONSES);
  check(
    "Responses tools left for the Responses translator",
    resp.tools === tools && resp.dropped === 0
  );
  const chat = normalizeOpenAICompatibleTools(
    [
      { type: "custom", name: "x", description: "d" },
      { type: "weird" },
      { type: "function", function: { name: "f" } },
    ],
    FORMATS.OPENAI
  );
  check(
    "other sources: named tool -> function, nameless dropped",
    chat.dropped === 1 &&
      chat.tools[0].type === "function" &&
      (chat.tools[0].function as Rec).name === "x"
  );
  // Through the Responses translator the custom tool keeps its { input } schema.
  const out = translateRequest(
    FORMATS.OPENAI_RESPONSES,
    FORMATS.OPENAI,
    "m",
    { input: "hi", tools: resp.tools },
    false,
    null,
    "openai-compatible-x"
  ) as Rec;
  const patch = out.tools.find((t: Rec) => t.function?.name === "apply_patch");
  check(
    "custom tool keeps its input schema",
    JSON.stringify(patch?.function?.parameters?.required) === '["input"]',
    JSON.stringify(patch)
  );

  const map = new Map([["mcp__x__q", { namespace: "mcp__x", name: "q" }]]);
  check("identity by wire name", resolveRequestToolIdentity(map, "mcp__x__q")?.name === "q");
  check(
    "dotted spelling of a known identity",
    resolveRequestToolIdentity(map, "mcp__x.q")?.namespace === "mcp__x"
  );
  check("unknown dotted name not guessed", resolveRequestToolIdentity(map, "other.q") === null);
  check(
    "plain object map, prototype keys ignored",
    resolveRequestToolIdentity({ a__b: { namespace: "a", name: "b" } }, "constructor") === null
  );
}

write(failed ? `\nFAIL  ${failed} check(s) failed` : "\nPASS  all Claude cache and request checks");
process.exit(failed ? 1 : 0);
