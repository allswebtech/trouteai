// Tool calls for Claude clients:
// - tool calls a model writes into the text as <tool_call>{...}</tool_call> or
//   `TOOL_CALL Name: {...}` become tool_use blocks, as <invoke> blocks already did
//   (helpers/xmlToolCalls.ts, response/openai-to-claude.ts);
// - a tool name an upstream gives back in another case gets the spelling the request declared,
//   streamed and not, and a known Claude Code tool its Claude Code spelling when nothing was
//   declared (helpers/claudeToolName.ts, handlers/responseTranslator.ts);
// - a Codex Responses tool call reaches a Claude client as one tool_use with its name (no
//   second, empty one).
// No network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-text-tool-calls.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { translateResponse, initState, initTranslators } =
  await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const { translateNonStreamingResponse } =
  await import("../../open-sse/handlers/responseTranslator.ts");
const { openaiToClaudeResponse } =
  await import("../../open-sse/translator/response/openai-to-claude.ts");
const { extractXmlInvokeBlocks } =
  await import("../../open-sse/translator/helpers/xmlToolCalls.ts");
const { restoreClaudeToolName, declaredToolNames } =
  await import("../../open-sse/translator/helpers/claudeToolName.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const json = (v: unknown) => JSON.stringify(v);

const schemaMap = (...names: string[]) =>
  new Map(names.map((n) => [n, { type: "object", properties: {} }]));

/** Stream content pieces (and optional structured tool calls) to a Claude client. */
function claudeStream(
  pieces: Array<string | Record<string, unknown>>,
  toolSchemas: Map<string, unknown> | null = schemaMap("Bash", "Read")
) {
  const state: Record<string, unknown> = {
    toolCalls: new Map(),
    provider: "deepseek",
    toolSchemas,
  };
  const events: any[] = [];
  const mk = (i: number, delta: Record<string, unknown>, fin: string | null = null) => ({
    id: "chatcmpl-abcdefgh",
    object: "chat.completion.chunk",
    created: 1,
    model: "deepseek-v4",
    choices: [
      { index: 0, delta: i === 0 ? { role: "assistant", ...delta } : delta, finish_reason: fin },
    ],
  });
  pieces.forEach((p, i) =>
    events.push(
      ...(openaiToClaudeResponse(mk(i, typeof p === "string" ? { content: p } : p), state) || [])
    )
  );
  events.push(...(openaiToClaudeResponse(mk(pieces.length, {}, "stop"), state) || []));
  events.push(...(openaiToClaudeResponse(null, state) || []));
  const blocks = new Map<number, { type: string; text: string; name?: string; input?: any }>();
  for (const e of events) {
    if (e.type === "content_block_start") {
      blocks.set(e.index, {
        type: e.content_block.type,
        text: "",
        name: e.content_block.name,
        input: e.content_block.input,
      });
    }
    if (e.type === "content_block_delta") {
      const b = blocks.get(e.index)!;
      b.text += e.delta.text ?? e.delta.thinking ?? e.delta.partial_json ?? "";
    }
  }
  const stop = events.find((e) => e.type === "message_delta")?.delta?.stop_reason;
  return { blocks: [...blocks.values()], stop };
}
const toolUses = (r: ReturnType<typeof claudeStream>) =>
  r.blocks.filter((b) => b.type === "tool_use");
const text = (r: ReturnType<typeof claudeStream>) =>
  r.blocks
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");

// ── <tool_call> and TOOL_CALL ───────────────────────────────────────────────
{
  const r = claudeStream([
    "Let me look.",
    '<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>',
  ]);
  const t = toolUses(r);
  check(
    "<tool_call> JSON becomes a tool_use",
    t.length === 1 && t[0].name === "Bash" && json(t[0].input) === '{"command":"ls"}',
    json(r.blocks)
  );
  check("the text before it stays text", text(r) === "Let me look.", text(r));
  check("stop reason is tool_use", r.stop === "tool_use", String(r.stop));
}
{
  const r = claudeStream([
    "<tool_call>",
    '{"name":"Read",',
    '"arguments":"{\\"file_path\\":\\"/a\\"}"}',
    "</tool_call>",
  ]);
  const t = toolUses(r);
  check(
    "a <tool_call> split over chunks, arguments as a JSON string",
    t.length === 1 && t[0].name === "Read" && t[0].input?.file_path === "/a" && text(r) === "",
    json(r.blocks)
  );
}
{
  const r = claudeStream(['TOOL_CALL Read: {"file_path":"/tmp/x"}']);
  const t = toolUses(r);
  check(
    "TOOL_CALL Name: {...} becomes a tool_use",
    t.length === 1 && t[0].name === "Read" && t[0].input?.file_path === "/tmp/x",
    json(r.blocks)
  );
}
{
  const r = claudeStream(["TOOL_CALL Read: ", '{"file_path":"/b", "n": {"x": "}"}', "}"]);
  const t = toolUses(r);
  check(
    "a TOOL_CALL object split over chunks with a brace inside a string",
    t.length === 1 && t[0].input?.file_path === "/b" && t[0].input?.n?.x === "}",
    json(r.blocks)
  );
}
{
  const r = claudeStream([
    '<tool_call>{"name":"example","arguments":{}}</tool_call> is the format.',
  ]);
  check(
    "a <tool_call> for a tool the request does not have stays text",
    toolUses(r).length === 0 && text(r).includes("<tool_call>"),
    json(r.blocks)
  );
}
{
  const r = claudeStream(['<tool_call>{"name":"Bash","arguments":{}}</tool_call>'], null);
  check("with no tools declared it stays text", toolUses(r).length === 0, json(r.blocks));
}
{
  const r = claudeStream(["<tool_call>not json</tool_call> and more"]);
  check(
    "a <tool_call> with no JSON stays text",
    toolUses(r).length === 0 && text(r) === "<tool_call>not json</tool_call> and more",
    text(r)
  );
}
{
  const r = claudeStream(['<tool_call>{"name":"Bash","arguments":[1]}</tool_call>']);
  check("array arguments are not a call", toolUses(r).length === 0, json(r.blocks));
}
{
  const r = claudeStream(["We say TOOL_CALL Read: ", "then the path."]);
  check(
    "TOOL_CALL in prose is released as text at once",
    toolUses(r).length === 0 && text(r) === "We say TOOL_CALL Read: then the path.",
    text(r)
  );
}
{
  const r = claudeStream(["<tool_call>", "Here is how it works"]);
  check(
    "a <tool_call> tag followed by prose is released",
    toolUses(r).length === 0 && text(r) === "<tool_call>Here is how it works",
    text(r)
  );
}
{
  const r = claudeStream(['<tool_call>{"name":"Bash","arguments":{"command":"ls"']);
  check(
    "a cut <tool_call> reaches the client as text at the end",
    toolUses(r).length === 0 && text(r).startsWith("<tool_call>{"),
    text(r)
  );
}
{
  const r = claudeStream([
    '<invoke name="Bash"><parameter name="command">pwd</parameter></invoke>',
  ]);
  const t = toolUses(r);
  check(
    "<invoke> keeps working and keeps the declared spelling Bash",
    t.length === 1 && t[0].name === "Bash" && t[0].input?.command === "pwd",
    json(r.blocks)
  );
}
{
  const r = claudeStream(
    ['<invoke name="Bash"><parameter name="command">pwd</parameter></invoke>'],
    schemaMap("bash")
  );
  check(
    "<invoke> for a client that declared bash gives bash",
    toolUses(r)[0]?.name === "bash",
    json(r.blocks)
  );
}
{
  const state: Record<string, string> = {};
  const r = extractXmlInvokeBlocks(
    '<invoke name="x"><parameter name="__proto__">p</parameter></invoke>',
    state
  );
  const args = r.toolCalls[0]?.args as Record<string, unknown>;
  check(
    "a parameter named __proto__ stays data",
    Object.getPrototypeOf(args) === Object.prototype && Object.hasOwn(args, "__proto__")
  );
}
{
  // Many small chunks of one long held call: the held text is not rescanned per chunk.
  const state: Record<string, string> = {};
  const parts = ['TOOL_CALL Write: {"content": "'];
  for (let i = 0; i < 20000; i++) parts.push("abcdefghij");
  parts.push('"}');
  const t0 = performance.now();
  let calls = 0;
  for (const p of parts) calls += extractXmlInvokeBlocks(p, state, () => true).toolCalls.length;
  const ms = performance.now() - t0;
  check(
    "a 200 kB call in 20000 chunks is parsed once, quickly",
    calls === 1 && ms < 300,
    `${ms.toFixed(1)} ms`
  );
}

// ── tool name casing ────────────────────────────────────────────────────────
const declaredCC = declaredToolNames(schemaMap("Bash", "CronCreate", "mcp__x__Tool"));
check("bash -> declared Bash", restoreClaudeToolName("bash", declaredCC) === "Bash");
check(
  "croncreate -> declared CronCreate",
  restoreClaudeToolName("croncreate", declaredCC) === "CronCreate"
);
check("an exact name is kept", restoreClaudeToolName("Bash", declaredCC) === "Bash");
check(
  "mcp names keep their case",
  restoreClaudeToolName("MCP__X__TOOL", declaredCC) === "mcp__x__Tool"
);
const declaredLower = declaredToolNames([
  { name: "read" },
  { type: "function", function: { name: "bash" } },
]);
check(
  "a client that declared read gets read",
  restoreClaudeToolName("Read", declaredLower) === "read"
);
check(
  "tools arrays work too (OpenAI shape)",
  restoreClaudeToolName("BASH", declaredLower) === "bash"
);
check("nothing declared: bash -> Bash", restoreClaudeToolName("bash", null) === "Bash");
check(
  "nothing declared: an unknown name is kept",
  restoreClaudeToolName("my_tool", null) === "my_tool"
);
check(
  "an identity alias entry does not pin the lowercase name",
  restoreClaudeToolName("croncreate", declaredCC, new Map([["croncreate", "croncreate"]])) ===
    "CronCreate"
);
check(
  "a real rename in the alias map wins",
  restoreClaudeToolName("t_1", declaredCC, new Map([["t_1", "LongToolName"]])) === "LongToolName"
);
check(
  "a prototype name is not looked up",
  restoreClaudeToolName("constructor", null) === "constructor"
);
check("an empty name stays empty", restoreClaudeToolName("", declaredCC) === "");
{
  const r = claudeStream([
    {
      tool_calls: [
        { index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: "" } },
      ],
    },
    { tool_calls: [{ index: 0, function: { arguments: '{"command":"ls"}' } }] },
  ]);
  check(
    "a streamed structured call named bash reaches the client as Bash",
    toolUses(r).length === 1 && toolUses(r)[0].name === "Bash",
    json(r.blocks)
  );
}
{
  const out = translateNonStreamingResponse(
    {
      id: "chatcmpl-1",
      object: "chat.completion",
      model: "m",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "call_a", type: "function", function: { name: "croncreate", arguments: "{}" } },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    },
    FORMATS.OPENAI,
    FORMATS.CLAUDE,
    null,
    schemaMap("CronCreate")
  ) as any;
  const tu = out.content.find((b: any) => b.type === "tool_use");
  check(
    "non-streamed: croncreate -> declared CronCreate",
    tu?.name === "CronCreate",
    json(out.content)
  );
  const out2 = translateNonStreamingResponse(
    {
      id: "chatcmpl-2",
      object: "chat.completion",
      model: "m",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "call_b", type: "function", function: { name: "Read", arguments: "{}" } },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    },
    FORMATS.OPENAI,
    FORMATS.CLAUDE,
    null,
    schemaMap("read")
  ) as any;
  check(
    "non-streamed: a client that declared read gets read",
    out2.content.find((b: any) => b.type === "tool_use")?.name === "read",
    json(out2.content)
  );
}

// ── Codex Responses tool call to a Claude client ─────────────────────────────
{
  const state: Record<string, any> = {
    ...(initState(FORMATS.CLAUDE) as Record<string, unknown>),
    provider: "codex",
    toolSchemas: schemaMap("Bash"),
  };
  const events: any[] = [];
  const feed = (chunk: unknown) =>
    events.push(
      ...(translateResponse(FORMATS.OPENAI_RESPONSES, FORMATS.CLAUDE, chunk, state) || [])
    );
  feed({
    type: "response.created",
    response: { id: "resp_1", model: "gpt-5.5", status: "in_progress" },
  });
  feed({
    type: "response.output_item.added",
    output_index: 0,
    item: { type: "function_call", id: "fc_1", call_id: "call_x", name: "Bash", arguments: "" },
  });
  feed({
    type: "response.function_call_arguments.delta",
    output_index: 0,
    item_id: "fc_1",
    delta: '{"command":',
  });
  feed({
    type: "response.function_call_arguments.delta",
    output_index: 0,
    item_id: "fc_1",
    delta: '"ls"}',
  });
  feed({
    type: "response.function_call_arguments.done",
    output_index: 0,
    item_id: "fc_1",
    arguments: '{"command":"ls"}',
  });
  feed({
    type: "response.output_item.done",
    output_index: 0,
    item: {
      type: "function_call",
      id: "fc_1",
      call_id: "call_x",
      name: "Bash",
      arguments: '{"command":"ls"}',
    },
  });
  feed({
    type: "response.completed",
    response: { id: "resp_1", status: "completed", usage: { input_tokens: 5, output_tokens: 3 } },
  });
  feed(null);
  const starts = events.filter(
    (e) => e.type === "content_block_start" && e.content_block?.type === "tool_use"
  );
  check(
    "Codex -> Claude: one tool_use, with its name",
    starts.length === 1 &&
      starts[0].content_block.name === "Bash" &&
      starts[0].content_block.id === "call_x",
    json(starts)
  );
}

process.stdout.write(
  failed === 0 ? "PASS  all text tool call checks\n" : `FAIL  ${failed} check(s)\n`
);
process.exit(failed === 0 ? 0 : 1);
