// The direct Kiro answer path for Claude clients (kiro-to-claude.ts) reads tool calls a non-Claude
// Kiro model writes as text the way the path through OpenAI chunks does (openai-to-claude.ts):
// DeepSeek's DSML markup, Dots blocks and `<invoke>` blocks, also when a block is cut between text
// pieces (an `<invoke>` after a lone "<" at the end of one, DSML after its marker). Unfinished
// markup is text at the end; a Claude model's markup always stays text; a dropped attempt forgets
// what it held. Offline.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-kiro-claude-text-calls.mts
import { createClaudeAnswerWriter } from "../../open-sse/translator/response/kiro-to-claude.ts";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
}

type Ev = Record<string, any>;
function newState() {
  return {
    endDetected: false,
    finishEmitted: false,
    startEmitted: false,
    stopSeen: false,
    hasToolCalls: false,
    toolCallIndex: 0,
    seenToolIds: new Map(),
    toolArgsEmitted: new Map(),
    toolArgsBuffered: new Map(),
  } as any;
}
const DECLARED = [{ name: "Grep" }, { name: "Read" }, { name: "search" }];

function write(
  model: string,
  pieces: string[],
  opts: { declared?: unknown; drop?: number; tools?: Array<[string, string, string]> } = {}
) {
  const out: string[] = [];
  const dec = new TextDecoder();
  const w = createClaudeAnswerWriter({ enqueue: (c: Uint8Array) => out.push(dec.decode(c)) }, newState(), model, {
    declaredTools: opts.declared === undefined ? DECLARED : opts.declared,
  });
  w.start();
  pieces.forEach((p, i) => {
    w.text(p);
    if (opts.drop === i) w.dropAttempt();
  });
  for (const [i, [id, name, args]] of (opts.tools || []).entries()) {
    w.toolStart(i, id, name);
    w.toolArgs(i, id, args);
  }
  w.finish();
  const events: Ev[] = out
    .join("")
    .split("\n")
    .filter((l) => l.startsWith("data: "))
    .map((l) => JSON.parse(l.slice(6)));
  const text = events
    .filter((e) => e.type === "content_block_delta" && e.delta?.type === "text_delta")
    .map((e) => e.delta.text)
    .join("");
  const starts = events.filter((e) => e.type === "content_block_start");
  const uses = starts
    .filter((e) => e.content_block?.type === "tool_use")
    .map((e) => {
      const json = events
        .filter((d) => d.type === "content_block_delta" && d.index === e.index && d.delta?.type === "input_json_delta")
        .map((d) => d.delta.partial_json)
        .join("");
      return { id: e.content_block.id, name: e.content_block.name, input: json ? JSON.parse(json) : {} };
    });
  const stop = events.find((e) => e.type === "message_delta")?.delta?.stop_reason;
  // Every block is closed once, in order.
  const opened = starts.map((e) => e.index);
  const closed = events.filter((e) => e.type === "content_block_stop").map((e) => e.index);
  const balanced = JSON.stringify(opened) === JSON.stringify(closed);
  return { text, uses, stop, balanced, events };
}
const j = (v: unknown) => JSON.stringify(v).slice(0, 300);
const MODEL = "deepseek-3.2";
const INVOKE = '<invoke name="Grep"><parameter name="path">/a</parameter></invoke>';
const DSML = "<｜DSML｜:Read>\n<file_path>/b.txt</file_path>\n</｜DSML｜:Read>";
const DOTS = '<dots_function_call>{"name":"search","arguments":{"query":"tables"}}</dots_function_call>';

// 1. An `<invoke>` block cut after its "<" (the corpus case): one tool call, the text before it.
{
  const r = write(MODEL, ["ready file < Grüße end. 日本語 end. ready<", INVOKE.slice(1)]);
  check("invoke cut after '<': one Grep call", r.uses.length === 1 && r.uses[0].name === "Grep", j(r.uses));
  check("invoke cut after '<': its input", r.uses[0]?.input?.path === "/a", j(r.uses));
  check("invoke cut after '<': the text before it, without the '<'", r.text === "ready file < Grüße end. 日本語 end. ready", j(r.text));
  check("invoke cut after '<': stop_reason tool_use", r.stop === "tool_use", String(r.stop));
  check("invoke cut after '<': blocks balanced", r.balanced);
}
// 2. The same with Kiro's own tool call after it: both calls, Kiro's first (its own frame).
{
  const r = write(MODEL, ["ok<", INVOKE.slice(1)], { tools: [["tooluse_A1", "Read", '{"file_path":"/c"}']] });
  check("with a Kiro tool call: two tool_use blocks", r.uses.length === 2, j(r.uses));
  check("with a Kiro tool call: Kiro's call keeps its input", r.uses.some((u) => u.name === "Read" && u.input.file_path === "/c"), j(r.uses));
  check("with a Kiro tool call: blocks balanced", r.balanced);
}
// 3. DSML, whole and in one-character pieces.
for (const [label, pieces] of [
  ["DSML whole", ["Reading. ", DSML]],
  // The DSML reader knows a marker once `｜DSML｜` is in one piece (both paths share it).
  ["DSML cut inside the name and the arguments", ["Reading. ", "<｜DSML｜:Re", "ad>\n<file_path>/b.txt</file", "_path>\n</｜DSML｜:Read>"]],
] as Array<[string, string[]]>) {
  const r = write(MODEL, pieces);
  check(`${label}: one Read call`, r.uses.length === 1 && r.uses[0].name === "Read", j(r.uses));
  check(`${label}: its input`, r.uses[0]?.input?.file_path === "/b.txt", j(r.uses));
  check(`${label}: no DSML marker in the text`, !/DSML/.test(r.text) && r.text === "Reading. ", j(r.text));
  check(`${label}: stop_reason tool_use`, r.stop === "tool_use", String(r.stop));
}
// 4. A Dots block.
{
  const r = write(MODEL, ["Looking. ", DOTS.slice(0, 25), DOTS.slice(25)]);
  check("Dots: one search call", r.uses.length === 1 && r.uses[0].name === "search", j(r.uses));
  check("Dots: its input", r.uses[0]?.input?.query === "tables", j(r.uses));
  check("Dots: no marker in the text", !/dots_function_call/.test(r.text), j(r.text));
}
// 5. Unfinished markup at the end is text, nothing is lost.
for (const [label, tail] of [
  ["a lone '<'", "<"],
  ["an unclosed DSML opener", "<｜DSML｜:Read>\n<file_path>/x"],
  ["an unclosed Dots block", '<dots_function_call>{"name":"search"'],
  ["an unclosed invoke", '<invoke name="Grep"><parameter name="path">/a'],
] as Array<[string, string]>) {
  const r = write(MODEL, ["Answer ", tail]);
  check(`${label} at the end: no tool call`, r.uses.length === 0, j(r.uses));
  check(`${label} at the end: kept as text`, r.text.startsWith("Answer ") && r.text.length > "Answer ".length, j(r.text));
  check(`${label} at the end: stop_reason end_turn`, r.stop === "end_turn", String(r.stop));
  check(`${label} at the end: blocks balanced`, r.balanced);
}
// 6. A '<' that starts ordinary text goes on as text.
{
  const r = write(MODEL, ["a <", "b and c > d"]);
  check("'<' then prose: all of it text", r.text === "a <b and c > d" && r.uses.length === 0, j(r));
}
// 7. A Claude model: such text is prose, sent as Kiro wrote it.
{
  const r = write("claude-sonnet-4.6", ["see <", INVOKE.slice(1), " and ", DSML]);
  check("Claude model: no tool call from text", r.uses.length === 0, j(r.uses));
  check("Claude model: the text as written", r.text === `see ${INVOKE} and ${DSML}`, j(r.text));
}
// 8. A dropped attempt forgets held markup.
{
  const r = write(MODEL, ["<｜DSML｜:Re", "Fresh answer."], { drop: 0 });
  check("dropped attempt: the held opener does not come back", r.text === "Fresh answer." && r.uses.length === 0, j(r));
}
// 9. Empty pieces and no declared tools.
{
  const r = write(MODEL, ["", "Hi", ""], { declared: null });
  check("empty pieces: plain text", r.text === "Hi" && r.uses.length === 0 && r.stop === "end_turn", j(r));
  const d = write(MODEL, [DOTS], { declared: null });
  check("Dots without declared tools: still read", d.uses.length === 1 && d.uses[0].name === "search", j(d.uses));
}
// 10. A cut opener still held when a structured call starts is text of the block before the call.
{
  const r = write(MODEL, ["Running the TES", "T"], {
    declared: [...DECLARED, { name: "Bash" }],
    tools: [["tooluse_bash1", "Bash", '{"command":"npm test"}']],
  });
  const blocks = r.events
    .filter((e) => e.type === "content_block_start")
    .map((e) =>
      e.content_block.type === "tool_use"
        ? `tool_use:${e.content_block.name}`
        : `${e.content_block.type}:` +
          r.events
            .filter((d) => d.type === "content_block_delta" && d.index === e.index && d.delta?.type === "text_delta")
            .map((d) => d.delta.text)
            .join("")
    );
  check("held T before a structured call: in the text block before it", j(blocks) === j(["text:Running the TEST", "tool_use:Bash"]), j(blocks));
  check("held T before a structured call: blocks balanced", r.balanced);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
