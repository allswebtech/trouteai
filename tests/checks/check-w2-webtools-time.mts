// Tool calls written as text by web-cookie models (open-sse/translator/webTools.ts): an answer
// that opens a <tool> or <tool_call block and never closes it is read in a moment, not in
// minutes (the parse runs on the server's only thread, so a slow one stops every other request),
// and every answer that parsed before parses to the same result. No network. Run from the
// repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-webtools-time.mts
import { parseToolCallsFromText } from "../../open-sse/translator/webTools.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const TOOLS = [
  { type: "function", function: { name: "read_file", parameters: {} } },
  { type: "function", function: { name: "run_command", parameters: {} } },
];

// ---- the same results as before ----
const SAME: Array<{ name: string; text: string; tools?: unknown; want: unknown }> = [
  {
    name: "a <tool> block with spaces and newlines around the JSON",
    text: 'I will read it.\n<tool>  \n {"name": "read_file", "arguments": {"path": "a.txt"}} \n </tool>\nDone.',
    want: {
      content: "I will read it.\nDone.",
      toolCalls: [
        {
          id: "call_0",
          type: "function",
          function: { name: "read_file", arguments: '{"path":"a.txt"}' },
        },
      ],
    },
  },
  {
    name: "two <tool> blocks, the second without spaces",
    text: '<tool>{"name":"read_file","arguments":{"path":"a"}}</tool> and <tool>{"name":"run_command","arguments":{"cmd":"ls"}}</tool>',
    want: {
      content: "and",
      toolCalls: [
        {
          id: "call_0",
          type: "function",
          function: { name: "read_file", arguments: '{"path":"a"}' },
        },
        {
          id: "call_1",
          type: "function",
          function: { name: "run_command", arguments: '{"cmd":"ls"}' },
        },
      ],
    },
  },
  {
    name: "a <tool_call name=...> block (the name comes from the JSON)",
    text: 'Sure.\n<tool_call name="ignored">\n{"name": "run_command", "arguments": {"cmd": "pwd"}}\n</tool_call>',
    want: {
      content: "Sure.",
      toolCalls: [
        {
          id: "call_0",
          type: "function",
          function: { name: "run_command", arguments: '{"cmd":"pwd"}' },
        },
      ],
    },
  },
  {
    name: "a bare <tool_call> block with a tab before the closing angle",
    text: '<tool_call\t>{"name":"read_file","arguments":{}}</tool_call>',
    want: {
      content: "",
      toolCalls: [
        { id: "call_0", type: "function", function: { name: "read_file", arguments: "{}" } },
      ],
    },
  },
  {
    name: "<tool_callx> is no tool call tag",
    text: '<tool_callx>{"name":"read_file","arguments":{}}</tool_callx>',
    want: {
      content: '<tool_callx>{"name":"read_file","arguments":{}}</tool_callx>',
      toolCalls: null,
    },
  },
  {
    name: "a <tool> block cut off at the end stays text",
    text: 'Reading <tool>{"name": "read_file"',
    want: { content: 'Reading <tool>{"name": "read_file"', toolCalls: null },
  },
  {
    name: "a fenced JSON body inside <tool>",
    text: '<tool>```json\n{"name": "read_file", "arguments": {"path": "b"}}\n```</tool>',
    want: {
      content: "",
      toolCalls: [
        {
          id: "call_0",
          type: "function",
          function: { name: "read_file", arguments: '{"path":"b"}' },
        },
      ],
    },
  },
  {
    name: "an empty <tool></tool> and a later real block",
    text: '<tool></tool>x<tool>{"name":"read_file","arguments":{}}</tool>',
    want: {
      content: "<tool></tool>x",
      toolCalls: [
        { id: "call_0", type: "function", function: { name: "read_file", arguments: "{}" } },
      ],
    },
  },
  {
    // Only <tool> and <tool_call> blocks are calls now: JSON in prose stays text, so a quoted
    // example or a page the model read is never run as a tool call.
    name: "bare JSON with tools given stays text",
    text: 'Calling {"name": "read_file", "arguments": {"path": "c"}} now',
    tools: TOOLS,
    want: {
      content: 'Calling {"name": "read_file", "arguments": {"path": "c"}} now',
      toolCalls: null,
    },
  },
];
for (const c of SAME) {
  const got = parseToolCallsFromText(c.text, "call", c.tools);
  const same = JSON.stringify(got) === JSON.stringify(c.want);
  check(`unchanged: ${c.name}`, same, same ? "" : JSON.stringify(got));
}

// ---- time: an opening without its end ----
const BUDGET_MS = 1000;
const timed = (name: string, text: string, tools?: unknown) => {
  const t = performance.now();
  const got = parseToolCallsFromText(text, "call", tools);
  const ms = Math.round(performance.now() - t);
  check(`${name}: read in under ${BUDGET_MS} ms`, ms < BUDGET_MS, `${ms} ms`);
  check(`${name}: stays text`, got.toolCalls === null && got.content === text);
};
const SPACES = " ".repeat(3000);
timed("<tool> and 3000 spaces, no </tool>", `<tool>${SPACES}x`);
timed("<tool> and 3000 newlines, no </tool>", `<tool>${"\n".repeat(3000)}x`);
timed("<tool_call and 3000 spaces, no >", `<tool_call${SPACES}x`);
timed("<tool_call> and 3000 spaces, no </tool_call>", `<tool_call>${SPACES}x`);
timed("<tool> and 3000 spaces, no </tool>, tools given", `<tool>${SPACES}x`, TOOLS);

// ---- time: a long whitespace run inside a block (the lenient JSON reader) ----
{
  const run = " ".repeat(40000);
  const valid = `<tool>{"name": "read_file",${run}"arguments": {"path": "d"}}</tool>`;
  const t = performance.now();
  const got = parseToolCallsFromText(valid);
  const ms = Math.round(performance.now() - t);
  check(
    `a valid call with 40000 spaces inside: read in under ${BUDGET_MS} ms`,
    ms < BUDGET_MS,
    `${ms} ms`
  );
  check(
    "a valid call with 40000 spaces inside: the call is read",
    got.toolCalls?.[0]?.function?.name === "read_file" &&
      got.toolCalls?.[0]?.function?.arguments === '{"path":"d"}'
  );
  const t2 = performance.now();
  const bad = parseToolCallsFromText(`<tool>{"name"${run}x</tool>`);
  const ms2 = Math.round(performance.now() - t2);
  check(
    `a broken block with 40000 spaces inside: read in under ${BUDGET_MS} ms`,
    ms2 < BUDGET_MS,
    `${ms2} ms`
  );
  check("a broken block with 40000 spaces inside: stays text", bad.toolCalls === null);
}
// Unchanged: a closing fence after spaces and newlines, and a fence that does not end the body.
{
  const fenced = parseToolCallsFromText(
    '<tool>```json\n{"name": "read_file", "arguments": {}}  \n\n ```  </tool>'
  );
  check(
    "unchanged: a closing fence after spaces and newlines is taken off",
    JSON.stringify(fenced.toolCalls) ===
      '[{"id":"call_0","type":"function","function":{"name":"read_file","arguments":"{}"}}]',
    JSON.stringify(fenced)
  );
  const inner = parseToolCallsFromText(
    '<tool>{"name": "read_file", "arguments": {"q": "a ``` b"}}</tool>'
  );
  check(
    "unchanged: a fence inside a value stays",
    inner.toolCalls?.[0]?.function?.arguments === '{"q":"a ``` b"}',
    JSON.stringify(inner.toolCalls)
  );
}

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
