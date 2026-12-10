// Answers translated for Claude clients (open-sse/translator/response/openai-to-claude.ts,
// handlers/responseTranslator.ts, gemini-to-claude.ts) and Claude tool results sent to OpenAI:
// - a streamed tool call that reuses an index with a new id is a second call, not merged;
// - a tool call without an id, or whose arguments come before its name, is kept;
// - usage in the Responses names (input_tokens / output_tokens) is read;
// - two non-streamed tool calls without ids get different ids;
// - Read's `path` / `filePath` becomes `file_path`;
// - a failed Claude tool_result keeps a "[tool_error: true]" first line for OpenAI targets,
//   Kiro's old path included;
// - a Gemini safety stop is a refusal even after a tool call.
// No network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-claude-answer.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { translateResponse, initState, initTranslators } =
  await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const { translateNonStreamingResponse } =
  await import("../../open-sse/handlers/responseTranslator.ts");
const { openaiToClaudeResponse, claudeUsageFromOpenAI } =
  await import("../../open-sse/translator/response/openai-to-claude.ts");
const { applyToolCallShimToBuffer } =
  await import("../../open-sse/translator/helpers/toolCallShim.ts");
const { claudeToOpenAIRequest } =
  await import("../../open-sse/translator/request/claude-to-openai.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const json = (v: unknown) => JSON.stringify(v);

/** Feed tool-call deltas (one per chunk), finish with `fin`, and rebuild the tool_use blocks. */
function stream(toolDeltas: unknown[][], fin = "tool_calls") {
  const state: Record<string, unknown> = { toolCalls: new Map() };
  const events: any[] = [];
  const mk = (delta: Record<string, unknown>, finish: string | null = null, first = false) => ({
    id: "chatcmpl-abcdefgh",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    choices: [
      { index: 0, delta: first ? { role: "assistant", ...delta } : delta, finish_reason: finish },
    ],
  });
  events.push(...(openaiToClaudeResponse(mk({ content: "" }, null, true), state) || []));
  for (const tcs of toolDeltas) {
    events.push(...(openaiToClaudeResponse(mk({ tool_calls: tcs }), state) || []));
  }
  events.push(...(openaiToClaudeResponse(mk({}, fin), state) || []));
  events.push(...(openaiToClaudeResponse(null, state) || []));
  const blocks = new Map<number, { id: string; name: string; json: string; stopped: boolean }>();
  const order: number[] = [];
  let wellFormed = true;
  for (const e of events) {
    if (e.type === "content_block_start" && e.content_block.type === "tool_use") {
      if (blocks.has(e.index)) wellFormed = false;
      blocks.set(e.index, {
        id: e.content_block.id,
        name: e.content_block.name,
        json: "",
        stopped: false,
      });
      order.push(e.index);
    }
    if (e.type === "content_block_delta" && e.delta.type === "input_json_delta") {
      const b = blocks.get(e.index);
      if (!b || b.stopped) wellFormed = false;
      else b.json += e.delta.partial_json;
    }
    if (e.type === "content_block_stop" && blocks.has(e.index)) blocks.get(e.index)!.stopped = true;
  }
  for (const b of blocks.values()) if (!b.stopped) wellFormed = false;
  const stop = events.find((e) => e.type === "message_delta")?.delta?.stop_reason;
  return { calls: order.map((i) => blocks.get(i)!), wellFormed, stop, events };
}
const fn = (name: string | undefined, args: string | undefined) => ({
  ...(name !== undefined ? { name } : {}),
  ...(args !== undefined ? { arguments: args } : {}),
});

// ── streamed tool-call keying ────────────────────────────────────────────────
{
  const r = stream([
    [{ index: 0, id: "call_a", function: fn("Read", "") }],
    [{ index: 0, function: fn(undefined, '{"file_path":"a"}') }],
    [{ index: 0, id: "call_b", function: fn("Grep", "") }],
    [{ index: 0, function: fn(undefined, '{"pattern":"x"}') }],
  ]);
  check(
    "a reused index with a new id is a second call",
    r.wellFormed &&
      json(r.calls.map((c) => [c.id, c.name, c.json])) ===
        json([
          ["call_a", "Read", '{"file_path":"a"}'],
          ["call_b", "Grep", '{"pattern":"x"}'],
        ]),
    json(r.calls)
  );
}
{
  const r = stream([
    [{ index: 0, function: fn("Bash", '{"command":') }],
    [{ index: 0, function: fn(undefined, '"ls"}') }],
  ]);
  check(
    "a call without an id is kept with a minted id",
    r.wellFormed &&
      r.calls.length === 1 &&
      /^toolu_[a-f0-9]{32}$/.test(r.calls[0].id) &&
      r.calls[0].name === "Bash" &&
      r.calls[0].json === '{"command":"ls"}',
    json(r.calls)
  );
}
{
  const r = stream([
    [{ index: 0, function: fn(undefined, '{"q":') }],
    [{ index: 0, id: "call_late", function: fn("Search", '"x"}') }],
  ]);
  check(
    "arguments before the id and name are held, then sent once",
    r.wellFormed &&
      r.calls.length === 1 &&
      r.calls[0].id === "call_late" &&
      r.calls[0].name === "Search" &&
      r.calls[0].json === '{"q":"x"}',
    json(r.calls)
  );
}
{
  const r = stream([
    [{ index: 0, function: fn("Read", "") }],
    [{ index: 0, id: "call_real", function: fn(undefined, "{}") }],
  ]);
  check(
    "an id that comes after the block opened (on the name) does not start a second call",
    r.wellFormed && r.calls.length === 1 && r.calls[0].json === "{}",
    json(r.calls)
  );
}
{
  const r = stream([[{ index: 0, function: fn(undefined, '{"a":1}') }]]);
  check(
    "a call that never gets an id or name is still closed well-formed at the end",
    r.wellFormed && r.calls.length === 1 && r.calls[0].json === '{"a":1}',
    json(r.calls)
  );
}
{
  const r = stream([
    [{ index: 0, id: "c1", function: fn("Read", '{"file_path":"x"}') }],
    [{ index: 0, function: fn("Grep", '{"pattern":"y"}') }],
  ]);
  check(
    "a different name on a used index after arguments is a second call",
    r.wellFormed && json(r.calls.map((c) => c.name)) === json(["Read", "Grep"]),
    json(r.calls)
  );
}
{
  const r = stream([
    [{ index: 0, id: "c1", function: fn("Read", '{"file_') }],
    [{ index: 0, id: "c1", function: fn("Read", 'path":"x"}') }],
  ]);
  check(
    "fragments that repeat the same id and name stay one call",
    r.wellFormed && r.calls.length === 1 && r.calls[0].json === '{"file_path":"x"}',
    json(r.calls)
  );
}
{
  const r = stream([
    [
      { index: 0, id: "p1", function: fn("Read", '{"file_path":"a"}') },
      { index: 1, id: "p2", function: fn("Read", '{"file_path":"b"}') },
    ],
  ]);
  check(
    "parallel calls on two indexes stay two calls",
    r.wellFormed && json(r.calls.map((c) => c.id)) === json(["p1", "p2"]),
    json(r.calls)
  );
}
{
  const r = stream([
    [{ id: "n1", function: fn("Read", '{"file_path":"a"}') }],
    [{ id: "n2", function: fn("Grep", '{"pattern":"b"}') }],
  ]);
  check(
    "calls without an index are told apart by id, as before",
    r.wellFormed && json(r.calls.map((c) => c.id)) === json(["n1", "n2"]),
    json(r.calls)
  );
}
{
  const r = stream([
    [{ function: fn("Read", '{"file_path":') }],
    [{ id: "n9", function: fn(undefined, '"a"}') }],
  ]);
  check(
    "a call without index or id stays one call when its id comes later",
    r.wellFormed && r.calls.length === 1 && r.calls[0].json === '{"file_path":"a"}',
    json(r.calls)
  );
}

// ── usage names ──────────────────────────────────────────────────────────────
{
  const resp = claudeUsageFromOpenAI({
    input_tokens: 100,
    output_tokens: 20,
    input_tokens_details: { cached_tokens: 30 },
  });
  check(
    "Responses-named usage is read (cache taken off input)",
    resp.input_tokens === 70 && resp.output_tokens === 20 && resp.cache_read_input_tokens === 30,
    json(resp)
  );
  const chat = claudeUsageFromOpenAI({
    prompt_tokens: 100,
    completion_tokens: 5,
    prompt_tokens_details: { cached_tokens: 40 },
  });
  check(
    "Chat-named usage is unchanged",
    chat.input_tokens === 60 && chat.output_tokens === 5,
    json(chat)
  );
  const anth = claudeUsageFromOpenAI({
    input_tokens: 10,
    output_tokens: 3,
    cache_read_input_tokens: 500,
  });
  check(
    "Anthropic-named usage is not reduced twice",
    anth.input_tokens === 10 && anth.cache_read_input_tokens === 500,
    json(anth)
  );
  const both = claudeUsageFromOpenAI({
    prompt_tokens: 9,
    input_tokens: 99,
    completion_tokens: 1,
    output_tokens: 50,
  });
  check(
    "Chat names win when both are given",
    both.input_tokens === 9 && both.output_tokens === 1,
    json(both)
  );
  const none = claudeUsageFromOpenAI({ input_tokens: "7" as any });
  check("non-number counts are 0", none.input_tokens === 0 && none.output_tokens === 0, json(none));
}
{
  const state: any = { toolCalls: new Map() };
  const mk = (extra: Record<string, unknown>) => ({
    id: "chatcmpl-x",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    ...extra,
  });
  const out: any[] = [];
  out.push(
    ...(openaiToClaudeResponse(
      mk({
        choices: [{ index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: null }],
      }),
      state
    ) || [])
  );
  out.push(
    ...(openaiToClaudeResponse(
      mk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
      state
    ) || [])
  );
  out.push(
    ...(openaiToClaudeResponse(
      mk({ choices: [], usage: { input_tokens: 12, output_tokens: 4 } }),
      state
    ) || [])
  );
  out.push(...(openaiToClaudeResponse(null, state) || []));
  const usage = out.filter((e) => e.type === "message_delta").at(-1)?.usage;
  check(
    "a stream with Responses-named usage reports it",
    usage?.output_tokens === 4 && usage?.input_tokens === 12,
    json(usage)
  );
}

// ── non-streamed tool calls without ids ──────────────────────────────────────
{
  const out: any = translateNonStreamingResponse(
    {
      id: "chatcmpl-1",
      object: "chat.completion",
      model: "m",
      choices: [
        {
          index: 0,
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              { type: "function", function: { name: "Read", arguments: "{}" } },
              { type: "function", function: { name: "Grep", arguments: "{}" } },
              { id: "keep_me", type: "function", function: { name: "Bash", arguments: "{}" } },
            ],
          },
        },
      ],
    },
    FORMATS.OPENAI,
    FORMATS.CLAUDE
  );
  const ids = (out.content || []).filter((b: any) => b.type === "tool_use").map((b: any) => b.id);
  check(
    "id-less non-streamed calls get distinct ids, a real id is kept",
    ids.length === 3 && ids[0] !== ids[1] && ids[2] === "keep_me" && ids.every((id: string) => id),
    json(ids)
  );
}

// ── Read path aliases ────────────────────────────────────────────────────────
for (const [label, raw, want] of [
  ["path", '{"path":"/a"}', { file_path: "/a" }],
  ["filePath", '{"filePath":"/b","limit":"5"}', { file_path: "/b", limit: 5 }],
  ["file_path wins", '{"file_path":"/c","path":"/d"}', { file_path: "/c", path: "/d" }],
  ["empty file_path takes path", '{"file_path":"","path":"/e"}', { file_path: "/e" }],
  ["non-string path kept", '{"path":7}', { path: 7 }],
] as const) {
  const got = JSON.parse(applyToolCallShimToBuffer("Read", raw));
  const sorted = (o: Record<string, unknown>) => json(Object.entries(o).sort());
  check(`Read: ${label}`, sorted(got) === sorted(want as Record<string, unknown>), json(got));
}

// ── failed tool results for OpenAI targets ───────────────────────────────────
{
  const body = {
    max_tokens: 10,
    messages: [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "t1", name: "Bash", input: {} },
          { type: "tool_use", id: "t2", name: "Bash", input: {} },
          { type: "tool_use", id: "t3", name: "Bash", input: {} },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t1", is_error: true, content: "command not found" },
          { type: "tool_result", tool_use_id: "t2", is_error: true, content: "" },
          { type: "tool_result", tool_use_id: "t3", content: "fine" },
        ],
      },
    ],
  };
  const tools = (req: any) =>
    req.messages.filter((m: any) => m.role === "tool").map((m: any) => m.content);
  const openai = tools(claudeToOpenAIRequest("m", structuredClone(body), false, null));
  check(
    "a failed result keeps a [tool_error: true] first line, an empty one only the line",
    json(openai) === json(["[tool_error: true]\ncommand not found", "[tool_error: true]", "fine"]),
    json(openai)
  );
  const kiro = tools(
    claudeToOpenAIRequest("m", structuredClone(body), false, { _targetFormat: FORMATS.KIRO })
  );
  // The old Kiro path keeps the marker too: its Kiro step turns the line into status "error" and
  // sends the text without it (checked end to end in check-handoff-translator-fixes).
  check("on to Kiro the marker line is kept as well", json(kiro) === json(openai), json(kiro));
}

// ── Gemini safety after a tool call ──────────────────────────────────────────
{
  const state: any = initState(FORMATS.CLAUDE);
  const events: any[] = [];
  events.push(
    ...translateResponse(
      FORMATS.GEMINI,
      FORMATS.CLAUDE,
      {
        candidates: [
          {
            content: { role: "model", parts: [{ functionCall: { name: "Bash", args: {} } }] },
            index: 0,
          },
        ],
        modelVersion: "gemini-fake",
        responseId: "r1",
      },
      state
    )
  );
  events.push(
    ...translateResponse(
      FORMATS.GEMINI,
      FORMATS.CLAUDE,
      { candidates: [{ content: { role: "model", parts: [] }, finishReason: "SAFETY", index: 0 }] },
      state
    )
  );
  const stop = events.find((e) => e.type === "message_delta")?.delta?.stop_reason;
  check("Gemini SAFETY after a tool call is a refusal", stop === "refusal", String(stop));
}

process.stdout.write(
  failed === 0 ? "PASS  all Claude answer checks\n" : `FAIL  ${failed} check(s)\n`
);
process.exit(failed === 0 ? 0 : 1);
