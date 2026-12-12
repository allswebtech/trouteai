// A tool call a model writes into its text (`<invoke name="Grep">…</invoke>`, and for a request
// with tools `<tool_call>{…}</tool_call>` or `TOOL_CALL Read: {…}`) can be cut by a chunk
// boundary inside its opener: `ready<inv` + `oke name="Grep">…`. Neither half matched, so the
// call reached the client as text. The start of such an opener now waits for the next chunk;
// text that turns out not to be an opener comes out unchanged, nothing is lost, and the hold is
// bounded. Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-translator-resp-split-openers.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { extractXmlInvokeBlocks } =
  await import("../../open-sse/translator/helpers/xmlToolCalls.ts");
const { translateResponse, initState, initTranslators } =
  await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
type Json = Record<string, any>;
const json = (value: unknown) => JSON.stringify(value);

/** Feed `pieces` one after the other; what is still held at the end goes out as text (as the
 *  answer translators release it). */
function feed(pieces: string[], isDeclared?: (name: string) => boolean) {
  const state: Json = {};
  let text = "";
  const calls: Json[] = [];
  for (const piece of pieces) {
    const r = extractXmlInvokeBlocks(piece, state, isDeclared);
    text += r.cleaned;
    calls.push(...r.toolCalls);
  }
  text += state._xmlInvokeBuffer || "";
  return { text, calls, state };
}
const declared = (name: string) => ["Grep", "Read", "Bash"].includes(name);
/** Every way to cut `full` in two; the first failure is reported. */
function everyCut(name: string, full: string, want: (r: ReturnType<typeof feed>) => boolean,
  isDeclared?: (name: string) => boolean) {
  let bad = "";
  for (let cut = 0; cut <= full.length && !bad; cut++) {
    const r = feed([full.slice(0, cut), full.slice(cut)], isDeclared);
    if (!want(r)) bad = `cut ${cut}: ${json({ text: r.text, calls: r.calls.map((c) => c.name) })}`;
  }
  check(name, !bad, bad);
}

const invoke = 'ready<invoke name="Grep"><parameter name="path">/a</parameter></invoke> done';
everyCut("<invoke>: a call cut anywhere is one call, the text around it stays", invoke, (r) =>
  r.calls.length === 1 && r.calls[0].name === "Grep" && r.calls[0].args.path === "/a" &&
  r.text === "ready done");
everyCut("<invoke> with tools declared: the same", invoke, (r) =>
  r.calls.length === 1 && r.text === "ready done", declared);
{
  let bad = "";
  for (let a = 1; a < invoke.length - 1 && !bad; a += 3) {
    for (let b = a + 1; b < invoke.length && !bad; b += 5) {
      const r = feed([invoke.slice(0, a), invoke.slice(a, b), invoke.slice(b)]);
      if (r.calls.length !== 1 || r.text !== "ready done") bad = `${a},${b}: ${json(r.text)}`;
    }
  }
  check("<invoke> cut in three pieces: still one call", !bad, bad);
}
const tag = 'see <tool_call>{"name":"Read","arguments":{"file_path":"/a"}}</tool_call> ok';
everyCut("<tool_call> (tools declared): a call cut anywhere is one call", tag, (r) =>
  r.calls.length === 1 && r.calls[0].name === "Read" && r.text === "see  ok", declared);
const textCall = 'now TOOL_CALL Read: {"file_path":"/a"} ok';
everyCut("TOOL_CALL text (tools declared): a call cut anywhere is one call", textCall, (r) =>
  r.calls.length === 1 && r.calls[0].name === "Read" && r.calls[0].args.file_path === "/a" &&
  r.text === "now  ok", declared);
everyCut("<tool_call> without declared tools stays text, cut anywhere", tag, (r) =>
  r.calls.length === 0 && r.text === tag);
everyCut("TOOL_CALL text without declared tools stays text, cut anywhere", textCall, (r) =>
  r.calls.length === 0 && r.text === textCall);

// Text that only looks like the start of an opener.
for (const prose of [
  "a < b and c",
  "x <i>italic</i> y",
  "an <invoice> arrived",
  '<invoke name="x" broken',
  "TOOLS and TOOL_CALLS are words",
  "it ends with <",
  "it ends with T",
  "it ends with TOOL_CALL Read",
]) {
  everyCut(`prose ${json(prose)}: unchanged, cut anywhere`, prose, (r) =>
    r.calls.length === 0 && r.text === prose, declared);
}
{
  const r = feed(["ready<inv"]);
  check("an opener start at the end of a chunk is held, not sent", r.state._xmlInvokeBuffer === "<inv",
    json(r.state._xmlInvokeBuffer));
  const s: Json = {};
  const first = extractXmlInvokeBlocks("ready<inv", s);
  const second = extractXmlInvokeBlocks("ite you", s);
  check("the next chunk that does not complete it sends the held text at once",
    first.cleaned + second.cleaned === "ready<invite you" && !s._xmlInvokeBuffer,
    json([first.cleaned, second.cleaned, s._xmlInvokeBuffer]));
}
{
  const long = `x<invoke name="${"n".repeat(400)}`;
  const s: Json = {};
  const r = extractXmlInvokeBlocks(long, s);
  check("an opener tail longer than any real one is not held",
    r.cleaned === long && !s._xmlInvokeBuffer, String(s._xmlInvokeBuffer?.length ?? 0));
}
{
  const s: Json = {};
  const r = extractXmlInvokeBlocks("", s);
  check("an empty chunk holds nothing", r.cleaned === "" && !s._xmlInvokeBuffer);
}

// End to end: an OpenAI-format stream to a Claude client (a DeepSeek answer), opener split.
{
  const state: Json = initState(FORMATS.CLAUDE);
  state.provider = "deepseek";
  const chunk = (delta: Json, finish: string | null = null) => ({
    id: "chatcmpl-split1",
    object: "chat.completion.chunk",
    model: "deepseek-v4-flash",
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  const events: Json[] = [];
  const push = (c: unknown) => events.push(...(translateResponse(FORMATS.OPENAI, FORMATS.CLAUDE, c, state) || []));
  push(chunk({ role: "assistant", content: "ready<inv" }));
  push(chunk({ content: 'oke name="Grep"><parameter name="path">/a</parameter></invoke>' }));
  push(chunk({}, "stop"));
  push(null);
  const text = events
    .filter((e) => e?.type === "content_block_delta" && e.delta?.type === "text_delta")
    .map((e) => e.delta.text)
    .join("");
  const toolStarts = events.filter(
    (e) => e?.type === "content_block_start" && e.content_block?.type === "tool_use"
  );
  check("OpenAI -> Claude: the split <invoke> is a tool_use block, not text",
    toolStarts.length === 1 && toolStarts[0].content_block.name === "Grep" && !text.includes("<"),
    json({ text, tools: toolStarts.map((e) => e.content_block.name) }));
  check("OpenAI -> Claude: the text before it is kept", text === "ready", json(text));
}

// End to end with Markdown: the reader's hold and the Markdown hold keep the text's order.
// Claude Code always sends tools, so `T` and `<i` at a chunk end are held by both.
const { extractToolSchemaMap } =
  await import("../../open-sse/translator/response/openai-responses/toolSchemas.ts");
const { geminiToClaudeResponse } =
  await import("../../open-sse/translator/response/gemini-to-claude.ts");
const claudeTools = extractToolSchemaMap({
  tools: ["Bash", "Read", "Grep"].map((name) => ({
    name,
    input_schema: { type: "object", properties: { command: { type: "string" } } },
  })),
});
/** An OpenAI stream (DeepSeek) to a Claude client: `deltas` in order, then a finish. */
function openaiToClaude(deltas: Json[], withTools: boolean) {
  const state: Json = initState(FORMATS.CLAUDE);
  state.provider = "deepseek";
  if (withTools) state.toolSchemas = claudeTools;
  const events: Json[] = [];
  const push = (c: unknown) =>
    events.push(...(translateResponse(FORMATS.OPENAI, FORMATS.CLAUDE, c, state) || []));
  const chunk = (delta: Json, finish: string | null = null) => ({
    id: "chatcmpl-split2",
    object: "chat.completion.chunk",
    model: "deepseek-v4-flash",
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  push(chunk({ role: "assistant" }));
  for (const delta of deltas) push(chunk(delta));
  push(chunk({}, "stop"));
  push(null);
  return events;
}
const textOf = (events: Json[]) =>
  events
    .filter((e) => e?.type === "content_block_delta" && e.delta?.type === "text_delta")
    .map((e) => e.delta.text)
    .join("");
/** The blocks in order: "text:<its text>" or "tool_use:<name>". */
function blocksOf(events: Json[]) {
  const blocks = new Map<number, string>();
  for (const e of events) {
    if (e?.type === "content_block_start") {
      const b = e.content_block;
      blocks.set(e.index, b.type === "tool_use" ? `tool_use:${b.name}` : `${b.type}:`);
    } else if (e?.type === "content_block_delta" && e.delta?.type === "text_delta") {
      blocks.set(e.index, (blocks.get(e.index) ?? "?:") + e.delta.text);
    }
  }
  return [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
}
for (const [name, pieces, withTools] of [
  ["inline code ending in T, token by token (tools)", ["Use ", "`", "GET", "`", " or ", "`", "POST", "`", "."], true],
  ["inline code ending in T, token by token (tools): SELECT", ["Run ", "`", "SELEC", "T", "` first."], true],
  ["inline code cut after the T (tools)", ["Run `SELECT", "` first."], true],
  ["<i inside inline code (no tools)", ["Use `<i", "nput>` here."], false],
  ["<i inside inline code (tools)", ["Use `<i", "nput>` here."], true],
  ["List<i inside inline code (no tools)", ["A `List<i", "nt>` here."], false],
  ["bold that starts with T (tools)", ["Mark it **T", "ODO** now."], true],
  ["the answer ends inside inline code with T (tools)", ["Ends with `T"], true],
  ["the answer ends inside inline code with < (no tools)", ["Ends with `<"], false],
] as [string, string[], boolean][]) {
  const want = pieces.join("");
  const got = textOf(openaiToClaude(pieces.map((content) => ({ content })), withTools));
  check(`OpenAI -> Claude, ${name}: text unchanged`, got === want, json(got));
}
{
  const events = openaiToClaude(
    [
      { content: "Running the TES" },
      { content: "T" },
      {
        tool_calls: [{
          index: 0, id: "call_bash1", type: "function",
          function: { name: "Bash", arguments: '{"command":"npm test"}' },
        }],
      },
    ],
    true
  );
  const blocks = blocksOf(events);
  check("OpenAI -> Claude: a held T goes out before a structured tool call, in its text block",
    json(blocks) === json(["text:Running the TEST", "tool_use:Bash"]), json(blocks));
}
{
  const events = openaiToClaude(
    [
      { content: "Look at `" },
      {
        tool_calls: [{
          index: 0, id: "call_read1", type: "function",
          function: { name: "Read", arguments: '{"command":"x"}' },
        }],
      },
    ],
    true
  );
  const blocks = blocksOf(events);
  check("OpenAI -> Claude: a held Markdown token goes out before a structured tool call",
    json(blocks) === json(["text:Look at `", "tool_use:Read"]), json(blocks));
}
{
  // Gemini: a cut `<inv` before a functionCall part is text of the block before the call.
  const state: Json = { toolNameMap: null };
  const events: Json[] = [];
  const part = (parts: Json[], finishReason?: string) => ({
    responseId: "resp-split3",
    modelVersion: "gemini-3-flash",
    candidates: [{ content: { role: "model", parts }, ...(finishReason ? { finishReason } : {}) }],
  });
  for (const c of [
    part([{ text: "see <inv" }]),
    part([{ functionCall: { name: "Read", args: { command: "x" } } }]),
    part([], "STOP"),
  ]) events.push(...(geminiToClaudeResponse(c, state) || []));
  const blocks = blocksOf(events);
  check("Gemini -> Claude: a held <inv goes out before a structured function call",
    json(blocks) === json(["text:see <inv", "tool_use:Read"]), json(blocks));
}

process.stdout.write(failed ? `\nFAIL  ${failed} check(s) failed\n` : "\nPASS  all checks\n");
process.exit(failed ? 1 : 0);
