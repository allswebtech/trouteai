// A model (often a non-Anthropic one) can send an array or object tool argument as a JSON string
// (`"tags":"[\"a\"]"`), or the whole arguments as one string. A Claude client then gets an
// invalid tool call. The arguments are decoded where the tool's declared schema says array or
// object, streamed and not; a string the schema allows, text that is not JSON, and tools
// without a schema are left byte for byte. Existing shims (Read) still apply.
// No network: the helpers and translators are called directly with made-up answers.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-tool-arg-decode.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { repairToolArguments, applyToolCallShimToBuffer, hasToolCallShim } =
  await import("../../open-sse/translator/helpers/toolCallShim.ts");
const { openaiToClaudeResponse } =
  await import("../../open-sse/translator/response/openai-to-claude.ts");
const { translateNonStreamingResponse } =
  await import("../../open-sse/handlers/responseTranslator.ts");
const { extractToolSchemaMap } =
  await import("../../open-sse/translator/response/openai-responses/toolSchemas.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const schema = {
  type: "object",
  properties: {
    tags: { type: "array", items: { type: "string" } },
    meta: { type: "object", properties: { list: { type: "array" } } },
    note: { type: "string" },
    either: { type: ["string", "array"] },
    count: { type: "number" },
  },
};

// --- repairToolArguments ----------------------------------------------------------------
{
  const raw = JSON.stringify({ tags: '["a","b"]', note: '["kept"]', count: 2 });
  const out = JSON.parse(repairToolArguments(raw, schema));
  check(
    "an array sent as a JSON string is decoded; a string property is kept",
    Array.isArray(out.tags) && out.tags[1] === "b" && out.note === '["kept"]' && out.count === 2,
    JSON.stringify(out)
  );
  const nested = JSON.parse(
    repairToolArguments(JSON.stringify({ meta: '{"list":"[1,2]"}' }), schema)
  );
  check(
    "an object string is decoded, and an array string inside it too",
    Array.isArray(nested.meta?.list) && nested.meta.list[1] === 2,
    JSON.stringify(nested)
  );
  const whole = JSON.parse(
    repairToolArguments(JSON.stringify(JSON.stringify({ tags: ["x"] })), schema)
  );
  check(
    "whole arguments sent as one string are unwrapped",
    whole.tags?.[0] === "x",
    JSON.stringify(whole)
  );
  const either = JSON.stringify({ either: '["a"]' });
  check(
    "a property that may be a string is left as it is",
    repairToolArguments(either, schema) === either
  );
  const clean = JSON.stringify({ tags: ["a"], note: "n" });
  check("clean arguments come back byte for byte", repairToolArguments(clean, schema) === clean);
  const notJson = JSON.stringify({ tags: "[not json" });
  check("a string that is not JSON stays", repairToolArguments(notJson, schema) === notJson);
  const wrongType = JSON.stringify({ tags: '{"a":1}' });
  check(
    "JSON of the wrong type (object for an array) stays",
    repairToolArguments(wrongType, schema) === wrongType
  );
  check(
    "no schema: unchanged",
    repairToolArguments(JSON.stringify({ tags: "[1]" })) === JSON.stringify({ tags: "[1]" })
  );
  check("broken JSON: unchanged", repairToolArguments('{"tags":', schema) === '{"tags":');
  const proto = JSON.parse(repairToolArguments('{"__proto__":"[1]","tags":"[1]"}', schema));
  check(
    "a __proto__ key is not followed (no prototype change)",
    Object.getPrototypeOf(proto) === Object.prototype && Array.isArray(proto.tags)
  );
  check("a tool with array params counts as shimmed", hasToolCallShim("my_tool", schema));
  check(
    "a tool with only scalar params does not",
    !hasToolCallShim("my_tool", { type: "object", properties: { a: { type: "string" } } })
  );
  check("an empty buffer is {}", applyToolCallShimToBuffer("my_tool", "", schema) === "{}");
  const read = JSON.parse(
    applyToolCallShimToBuffer("Read", '{"file_path":"a.txt","limit":"99999"}', undefined)
  );
  check("the Read shim still applies", read.limit === 2000, JSON.stringify(read));

  const big = JSON.stringify({
    tags: JSON.stringify(Array.from({ length: 2000 }, (_, i) => `t${i}`)),
  });
  const t0 = performance.now();
  for (let i = 0; i < 200; i++) repairToolArguments(big, schema);
  const ms = (performance.now() - t0) / 200;
  check(`repair of a 2000-item argument takes ${ms.toFixed(3)} ms`, ms < 5);
}

// --- Streamed to a Claude client ----------------------------------------------------------
const requestBody = {
  tools: [
    { type: "function", function: { name: "tag_items", parameters: schema } },
    {
      type: "function",
      function: {
        name: "say",
        parameters: { type: "object", properties: { text: { type: "string" } } },
      },
    },
  ],
};
const mk = (i: number, delta: Record<string, unknown>, fin: string | null = null) => ({
  id: "chatcmpl-1",
  object: "chat.completion.chunk",
  created: 1,
  model: "glm-x",
  choices: [
    { index: 0, delta: i === 0 ? { role: "assistant", ...delta } : delta, finish_reason: fin },
  ],
});
function stream(name: string, pieces: string[]) {
  const state: Record<string, unknown> = {
    toolCalls: new Map(),
    toolSchemas: extractToolSchemaMap(requestBody),
  };
  const events: any[] = [];
  pieces.forEach((args, i) =>
    events.push(
      ...(openaiToClaudeResponse(
        mk(i, {
          tool_calls: [
            {
              index: 0,
              ...(i === 0 ? { id: "call_1", type: "function" } : {}),
              function: { ...(i === 0 ? { name } : {}), arguments: args },
            },
          ],
        }),
        state
      ) || [])
    )
  );
  events.push(...(openaiToClaudeResponse(mk(pieces.length, {}, "tool_calls"), state) || []));
  events.push(...(openaiToClaudeResponse(null, state) || []));
  return events
    .filter((e) => e.type === "content_block_delta" && e.delta?.type === "input_json_delta")
    .map((e) => e.delta.partial_json)
    .join("");
}
{
  const args = stream("tag_items", ['{"tags":', '"[\\"a\\",', '\\"b\\"]"}']);
  let parsed: any = null;
  try {
    parsed = JSON.parse(args);
  } catch {}
  check(
    "streamed: the array string reaches the client as an array",
    Array.isArray(parsed?.tags) && parsed.tags.length === 2,
    args
  );
  const plain = stream("say", ['{"text":"[1,2]"}']);
  check(
    "streamed: a tool with only a string param passes through unchanged",
    plain === '{"text":"[1,2]"}',
    plain
  );
}

// --- Not streamed ---------------------------------------------------------------------------
{
  const body = {
    id: "chatcmpl-1",
    object: "chat.completion",
    model: "glm-x",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "tag_items", arguments: '{"tags":"[\\"a\\"]"}' },
            },
            {
              id: "call_2",
              type: "function",
              function: { name: "say", arguments: '{"text":"[1]"}' },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
  };
  const out: any = translateNonStreamingResponse(
    body,
    FORMATS.OPENAI,
    FORMATS.CLAUDE,
    null,
    extractToolSchemaMap(requestBody)
  );
  const uses = (out?.content || []).filter((b: any) => b.type === "tool_use");
  check(
    "not streamed: the array string is decoded with the schema",
    Array.isArray(uses[0]?.input?.tags) && uses[0].input.tags[0] === "a",
    JSON.stringify(uses[0]?.input)
  );
  check("not streamed: a string param stays a string", uses[1]?.input?.text === "[1]");
  const noSchemas: any = translateNonStreamingResponse(body, FORMATS.OPENAI, FORMATS.CLAUDE);
  check(
    "not streamed without schemas: unchanged as before",
    noSchemas.content.find((b: any) => b.type === "tool_use")?.input?.tags === '["a"]'
  );
}
{
  const claudeTools = extractToolSchemaMap({ tools: [{ name: "x", input_schema: schema }] });
  check("Claude-format tools give their input_schema", claudeTools?.get("x") === schema);
}

process.stdout.write(failed ? `\n${failed} FAILED\n` : "\nall passed\n");
process.exit(failed ? 1 : 0);
