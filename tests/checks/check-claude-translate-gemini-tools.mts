// Gemini / Antigravity tool translation: id-less tool results paired with their call (and
// stable generated ids), tool responses paired per turn, functionResponse parts kept last in a
// merged turn, `$`-keys renamed inside function responses, schema walks that leave parameter
// names alone, the Codex `encrypted` schema key, the usage-only stream chunk, and the Claude
// Code billing line dropped from Gemini system text. No network.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-gemini-tools.mts
import { geminiToOpenAIRequest } from "../../open-sse/translator/request/gemini-to-openai.ts";
import { antigravityToOpenAIRequest } from "../../open-sse/translator/request/antigravity-to-openai.ts";
import { convertGeminiToInternal } from "../../src/app/api/v1beta/models/[...path]/convertGeminiToInternal.ts";
import {
  mergeConsecutiveSameRoleContents,
  openaiToGeminiRequest,
} from "../../open-sse/translator/request/openai-to-gemini.ts";
import { claudeToGeminiRequest } from "../../open-sse/translator/request/claude-to-gemini.ts";
import { sanitizeFunctionResponseData } from "../../open-sse/translator/request/openai-to-gemini/helpers.ts";
import { cleanJSONSchemaForAntigravity } from "../../open-sse/translator/helpers/geminiHelper.ts";
import { openaiToAntigravityResponse } from "../../open-sse/translator/response/openai-to-antigravity.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
type Rec = Record<string, any>;

// --- id-less Gemini tool results reach the model, ids are stable --------------------------------
{
  const contents = [
    { role: "user", parts: [{ text: "go" }] },
    {
      role: "model",
      parts: [
        { functionCall: { name: "read", args: { p: 1 } } },
        { functionCall: { name: "read", args: { p: 2 } } },
        { functionCall: { name: "ls", args: {} } },
      ],
    },
    {
      role: "user",
      parts: [
        { functionResponse: { name: "read", response: { result: "one" } } },
        { functionResponse: { name: "read", response: { result: "two" } } },
        { functionResponse: { name: "ls", response: { result: "dir" } } },
      ],
    },
    { role: "model", parts: [{ functionCall: { name: "read", args: { p: 3 } } }] },
    {
      role: "user",
      parts: [{ functionResponse: { name: "read", response: { result: "three" } } }],
    },
  ];
  for (const [label, run] of [
    ["gemini", () => geminiToOpenAIRequest("m", { contents: structuredClone(contents) }, false)],
    [
      "antigravity",
      () =>
        antigravityToOpenAIRequest(
          "m",
          { request: { contents: structuredClone(contents) } },
          false
        ),
    ],
    [
      "v1beta",
      () => convertGeminiToInternal({ contents: structuredClone(contents) } as any, "m", false),
    ],
  ] as const) {
    const r = run() as Rec;
    const calls = r.messages.filter((m: Rec) => m.tool_calls).flatMap((m: Rec) => m.tool_calls);
    const tools = r.messages.filter((m: Rec) => m.role === "tool");
    const pairs = tools.map((t: Rec) => {
      const call = calls.find((c: Rec) => c.id === t.tool_call_id);
      return `${call?.function?.name}:${JSON.parse(call?.function?.arguments ?? "{}").p ?? "-"}=${t.content}`;
    });
    // v1beta now sends every functionResponse of a turn (it used to keep only the first).
    const want = ['read:1="one"', 'read:2="two"', 'ls:-="dir"', 'read:3="three"'];
    check(
      `${label}: id-less results pair with their calls in order`,
      JSON.stringify(pairs) === JSON.stringify(want),
      pairs.join(" | ")
    );
    const again = run() as Rec;
    check(
      `${label}: generated ids are the same on every translation`,
      JSON.stringify(again.messages) === JSON.stringify(r.messages)
    );
  }
  // A call that kept its own id is answered by id; an id-less response takes a generated one.
  const mixed = geminiToOpenAIRequest(
    "m",
    {
      contents: [
        {
          role: "model",
          parts: [
            { functionCall: { id: "own", name: "f", args: {} } },
            { functionCall: { name: "f", args: {} } },
          ],
        },
        {
          role: "user",
          parts: [
            { functionResponse: { name: "f", response: { result: "x" } } },
            { functionResponse: { id: "own", name: "f", response: { result: "y" } } },
          ],
        },
      ],
    },
    false
  ) as Rec;
  const ids = mixed.messages.filter((m: Rec) => m.role === "tool").map((m: Rec) => m.tool_call_id);
  const callIds = mixed.messages[0].tool_calls.map((c: Rec) => c.id);
  check(
    "client id kept; id-less response takes the generated call",
    ids[0] === callIds[1] && ids[1] === "own" && callIds[0] === "own",
    JSON.stringify({ ids, callIds })
  );
  // An unanswered call in an earlier round cannot take a later response.
  const rounds = geminiToOpenAIRequest(
    "m",
    {
      contents: [
        { role: "model", parts: [{ functionCall: { name: "f", args: { n: 1 } } }] },
        { role: "user", parts: [{ text: "never mind" }] },
        { role: "model", parts: [{ functionCall: { name: "f", args: { n: 2 } } }] },
        {
          role: "user",
          parts: [{ functionResponse: { name: "f", response: { result: "late" } } }],
        },
      ],
    },
    false
  ) as Rec;
  const second = rounds.messages.filter((m: Rec) => m.tool_calls)[1].tool_calls[0].id;
  check(
    "response pairs with the call of its own round",
    rounds.messages.at(-1).tool_call_id === second
  );
}

// --- OpenAI -> Gemini: tool responses paired per turn, empty result kept ------------------------
{
  const tc = (id: string, name: string) => ({
    id,
    type: "function",
    function: { name, arguments: "{}" },
  });
  const r = openaiToGeminiRequest(
    "gemini-2.5-pro",
    {
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: null, tool_calls: [tc("call_1", "alpha")] },
        { role: "tool", tool_call_id: "call_1", content: "first" },
        { role: "user", content: "again" },
        { role: "assistant", content: null, tool_calls: [tc("call_1", "beta")] },
        { role: "tool", tool_call_id: "call_1", content: "" },
      ],
    },
    false
  ) as Rec;
  const frs = r.contents
    .flatMap((c: Rec) => c.parts)
    .filter((p: Rec) => p.functionResponse)
    .map((p: Rec) => p.functionResponse);
  check(
    "reused id: each turn keeps its own result and name",
    frs.length === 2 &&
      frs[0].name === "alpha" &&
      JSON.stringify(frs[0].response).includes("first") &&
      frs[1].name === "beta",
    JSON.stringify(frs)
  );
  // The tool's text goes as response.result itself (wrapped once, never parsed).
  check(
    "empty tool result still answers the call",
    frs[1] && JSON.stringify(frs[1].response) === '{"result":""}',
    JSON.stringify(frs[1]?.response)
  );
}

// --- merged turn keeps functionResponse parts last ---------------------------------------------
{
  const merged = mergeConsecutiveSameRoleContents([
    { role: "model", parts: [{ functionCall: { name: "f", args: {} } }] },
    { role: "user", parts: [{ functionResponse: { name: "f", response: {} } }] },
    { role: "user", parts: [{ text: "and also" }] },
    { role: "user", parts: [{ functionResponse: { name: "g", response: {} } }, { text: "more" }] },
  ] as any);
  const kinds = merged[1].parts
    .map((p: Rec) => (p.functionResponse ? `fr:${p.functionResponse.name}` : `t:${p.text}`))
    .join(",");
  check(
    "functionResponse parts last, each group in order",
    kinds === "t:and also,t:more,fr:f,fr:g",
    kinds
  );
  const plain = mergeConsecutiveSameRoleContents([
    { role: "user", parts: [{ text: "a" }] },
    { role: "user", parts: [{ text: "b" }] },
  ] as any);
  check("text-only merge unchanged", plain[0].parts.map((p: Rec) => p.text).join("") === "ab");
}

// --- $-keys renamed inside function responses ---------------------------------------------------
{
  const input = {
    $ref: "#/x",
    _ref: "kept",
    nested: [{ $id: 1, ok: true }],
    deep: { a: { b: "c" } },
  };
  const out = sanitizeFunctionResponseData(input) as Rec;
  check(
    "$ref renamed without overwriting _ref",
    out._ref === "kept" && out.__ref === "#/x" && !("$ref" in out),
    JSON.stringify(out)
  );
  check("nested $-keys renamed", out.nested[0]._id === 1 && out.nested[0].ok === true);
  check("input not mutated", input.$ref === "#/x" && (input.nested[0] as Rec).$id === 1);
  const clean = { a: [1, { b: 2 }], c: "x" };
  check(
    "payload without $-keys returned as is (no copy)",
    sanitizeFunctionResponseData(clean) === clean
  );
  const proto = JSON.parse('{"__proto__": {"polluted": true}, "$x": 1}');
  const safe = sanitizeFunctionResponseData(proto) as Rec;
  check(
    "__proto__ key stays a plain key",
    Object.getPrototypeOf(safe) === Object.prototype &&
      ({} as Rec).polluted === undefined &&
      Object.prototype.hasOwnProperty.call(safe, "__proto__")
  );
  let deep: Rec = { $v: 0 };
  for (let i = 0; i < 5000; i++) deep = { child: deep };
  let threw = false;
  try {
    sanitizeFunctionResponseData(deep);
  } catch {
    threw = true;
  }
  check("very deep payload does not overflow", !threw);
  const r = openaiToGeminiRequest(
    "gemini-2.5-pro",
    {
      messages: [
        { role: "user", content: "go" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "c", type: "function", function: { name: "f", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "c", content: JSON.stringify({ $ref: "#/defs/a", v: 1 }) },
      ],
    },
    false
  ) as Rec;
  // The tool's text is not parsed any more: JSON-looking text stays one string, so Gemini never
  // sees a `$ref` key in the response (an object result is still cleaned, see the Claude case).
  const text = JSON.stringify(r.contents);
  const fr = r.contents
    .flatMap((c: Rec) => c.parts)
    .find((p: Rec) => p.functionResponse)?.functionResponse;
  check(
    "OpenAI -> Gemini tool result has no $ref key",
    !!fr &&
      Object.keys(fr.response).join() === "result" &&
      fr.response.result === JSON.stringify({ $ref: "#/defs/a", v: 1 }),
    text.slice(-120)
  );
  const c = claudeToGeminiRequest(
    "gemini-2.5-pro",
    {
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "f", input: {} }] },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "t1",
              content: JSON.stringify({ $schema: "s", v: 1 }),
            },
          ],
        },
      ],
    },
    false
  ) as Rec;
  check(
    "Claude -> Gemini tool result has no $-key",
    !JSON.stringify(c.contents).includes('"$schema"'),
    JSON.stringify(c.contents).slice(-160)
  );
}

// --- schema walks leave parameter names alone; encrypted key stripped ---------------------------
{
  const cleaned = cleanJSONSchemaForAntigravity({
    type: "object",
    properties: {
      const: { type: "string" },
      additionalProperties: { type: "boolean" },
      anyOf: { type: "string" },
      allOf: { type: "string" },
      properties: { type: "string" },
      required: { type: "string" },
      type: { type: ["string", "null"] },
      message: { type: "string", encrypted: true },
      mode: { const: "fast" },
    },
    required: ["const", "additionalProperties", "properties", "message"],
  }) as Rec;
  const names = Object.keys(cleaned.properties).join(",");
  check(
    "keyword-named parameters survive",
    names === "const,additionalProperties,anyOf,allOf,properties,required,type,message,mode",
    names
  );
  check(
    "their schemas are intact",
    cleaned.properties.const.type === "string" &&
      cleaned.properties.additionalProperties.type === "boolean" &&
      cleaned.properties.anyOf.type === "string"
  );
  check(
    "required kept",
    JSON.stringify(cleaned.required) === '["const","additionalProperties","properties","message"]',
    JSON.stringify(cleaned.required)
  );
  check("type arrays inside properties still flattened", cleaned.properties.type.type === "string");
  check(
    "const inside a property still becomes enum",
    JSON.stringify(cleaned.properties.mode.enum) === '["fast"]',
    JSON.stringify(cleaned.properties.mode)
  );
  check("encrypted annotation stripped", !("encrypted" in cleaned.properties.message));
  const named = cleanJSONSchemaForAntigravity({
    type: "object",
    properties: { encrypted: { type: "boolean" } },
  }) as Rec;
  check("a parameter named encrypted is kept", named.properties.encrypted?.type === "boolean");
}

// --- usage-only chunk after the finish chunk ----------------------------------------------------
{
  const state: Rec = {};
  const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
  openaiToAntigravityResponse({ choices: [{ delta: { content: "hi" } }] }, state);
  const fin = openaiToAntigravityResponse(
    { choices: [{ delta: {}, finish_reason: "stop" }] },
    state
  ) as Rec;
  check("finish chunk without usage has none", fin.response.usageMetadata === undefined);
  const u = openaiToAntigravityResponse({ choices: [], usage }, state) as Rec;
  check(
    "usage-only chunk forwarded",
    u?.response?.usageMetadata?.totalTokenCount === 15 &&
      u.response.candidates[0].finishReason === undefined,
    JSON.stringify(u)
  );
  check(
    "second usage-only chunk not counted twice",
    openaiToAntigravityResponse({ choices: [], usage }, state) === null
  );
  const early: Rec = {};
  check(
    "usage before finish is held",
    openaiToAntigravityResponse({ choices: [], usage }, early) === null
  );
  const f2 = openaiToAntigravityResponse(
    { choices: [{ delta: {}, finish_reason: "stop" }] },
    early
  ) as Rec;
  check(
    "held usage goes out on the finish chunk",
    f2.response.usageMetadata.totalTokenCount === 15
  );
  check(
    "and not again after it",
    openaiToAntigravityResponse({ choices: [], usage }, early) === null
  );
}

// --- billing line dropped from Gemini system text ----------------------------------------------
{
  const r = openaiToGeminiRequest(
    "gemini-2.5-pro",
    {
      messages: [
        {
          role: "system",
          content: [
            { type: "text", text: "x-anthropic-billing-header: cc_version=1.2; cch=abc\n" },
            { type: "text", text: "You are helpful." },
          ],
        },
        { role: "system", content: "x-anthropic-billing-header: rotate\nKeep this." },
        { role: "user", content: "hi" },
      ],
    },
    false
  ) as Rec;
  const sys = JSON.stringify(r.systemInstruction);
  check(
    "billing line gone from system text",
    !sys.includes("billing-header") &&
      sys.includes("You are helpful.") &&
      sys.includes("Keep this."),
    sys
  );
  const other = openaiToGeminiRequest(
    "gemini-2.5-pro",
    {
      messages: [
        { role: "system", content: "Line one\nx-anthropic-billing-header: mid" },
        { role: "user", content: "hi" },
      ],
    },
    false
  ) as Rec;
  check(
    "only a leading billing line is removed",
    JSON.stringify(other.systemInstruction).includes("x-anthropic-billing-header: mid")
  );
}

write(failed ? `\nFAIL  ${failed} check(s) failed` : "\nPASS  all Gemini tool translation checks");
process.exit(failed ? 1 : 0);
