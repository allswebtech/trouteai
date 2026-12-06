// A textual tool call in a non-streaming OpenAI-format answer ("[Tool call: name]\nArguments:
// {...}") is read in linear time. The two old expressions ran over the rest of the text again from
// each "[Tool call:" (or each space after the last one) without a "]": an answer of 40,000 spaces
// or 8,000 such marks held the one process for seconds. The answer a client gets stays the same
// as with the old expressions (kept here as the reference). Pure text handling; no server, no
// network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-tool-header.mts
process.on("warning", () => {});
const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { sanitizeOpenAIResponse } = await import("../../open-sse/handlers/responseSanitizer.ts");

type Message = {
  content: unknown;
  tool_calls?: Array<{ function: { name: string; arguments: string } }>;
};
const answer = (content: string) =>
  (
    sanitizeOpenAIResponse({
      id: "chatcmpl-check",
      object: "chat.completion",
      created: 1,
      model: "m",
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    }) as { choices: Array<{ message: Message }> }
  ).choices[0].message;
const view = (m: Message) =>
  JSON.stringify([m.content, m.tool_calls?.map((t) => [t.function.name, t.function.arguments])]);

// ── The old reading, as the reference (texts below hold no "=" and no zero-width character, so
// the envelope strip only folds three or more line breaks and trims) ──
const strip = (text: string) => text.replace(/\n{3,}/g, "\n\n").trim();
function oldParse(content: string) {
  const normalized = strip(content);
  const at = normalized.lastIndexOf("[Tool call:");
  if (at < 0) return null;
  const candidate = normalized.slice(at);
  const header = candidate.match(/^\[Tool call:\s*([^\]\n]+)\]\s*\nArguments:\s*/);
  if (!header) return null;
  const name = header[1]?.trim();
  const rawArgs = candidate.slice(header[0].length).trim();
  if (!name || !rawArgs) return null;
  for (const decode of [
    (v: string) => v,
    (v: string) => {
      if (v.startsWith('"') && v.endsWith('"')) {
        const d = JSON.parse(v);
        return typeof d === "string" ? d : v;
      }
      return v;
    },
  ]) {
    try {
      return { name, args: JSON.parse(decode(rawArgs)) };
    } catch {}
  }
  return null;
}
function oldView(text: string) {
  const content = strip(text).replace(/\n{2,}/g, "\n\n");
  const call = oldParse(content);
  if (call) return JSON.stringify([null, [[call.name, JSON.stringify(call.args || {})]]]);
  if (/\[Tool call:[^\]\n]+\]\s*\nArguments:/.test(strip(content))) {
    return JSON.stringify([null, undefined]);
  }
  return JSON.stringify([content, undefined]);
}

// 1. The usual forms.
const usual: Array<[string, string]> = [
  ['[Tool call: get_weather]\nArguments: {"city":"Oslo"}', '[null,[["get_weather","{\\"city\\":\\"Oslo\\"}"]]]'],
  ['Let me check.\n[Tool call: f]  \nArguments:  {"a":1}', '[null,[["f","{\\"a\\":1}"]]]'],
  ['[Tool call: f]\n  Arguments: {"a":1}', '["[Tool call: f]\\n  Arguments: {\\"a\\":1}",null]'],
  ["[Tool call: f]\nArguments: not json", "[null,null]"],
  ["See [Tool call: f] in the docs.", '["See [Tool call: f] in the docs.",null]'],
  ["plain answer", '["plain answer",null]'],
];
for (const [text, want] of usual) {
  const got = view(answer(text)).replace(/undefined/g, "null");
  check(`read ${JSON.stringify(text.slice(0, 34))}`, got === want && got === oldView(text).replace(/undefined/g, "null"), got);
}

// 2. Same answer as the old reading on random texts made of the pieces that matter.
const pieces = [
  "[Tool call:", "[Tool call: ", "[Tool call:\t", "[Tool call: f]\nArguments: ", "]\nArguments:",
  "]", "\n", " ", "\t", "\r\n", "\n\n\n", "Arguments:", "Arguments: ", "f", "get_weather", "x y",
  '{"a":1}', '"{\\"b\\":2}"', "{", "}", "[", "Tool call", ":", " ",
  '[Tool call: get_weather]\nArguments: {"a":1}', '[Tool call:  f ] \t\nArguments:"{\\"b\\":2}"',
];
let seed = 0x85ebca6b;
const rand = (n: number) => {
  seed = (seed ^ (seed << 13)) >>> 0;
  seed = (seed ^ (seed >>> 17)) >>> 0;
  seed = (seed ^ (seed << 5)) >>> 0;
  return seed % n;
};
let mismatches = 0;
let firstMismatch = "";
let calls = 0;
let hidden = 0;
for (let i = 0; i < 40000; i++) {
  let text = "";
  const count = 1 + rand(10);
  for (let j = 0; j < count; j++) text += pieces[rand(pieces.length)];
  const want = oldView(text);
  if (want.startsWith("[null,[[")) calls++;
  else if (want.startsWith("[null")) hidden++;
  if (view(answer(text)) !== want) {
    mismatches++;
    if (!firstMismatch) firstMismatch = JSON.stringify(text);
  }
}
check(
  "40000 random texts give the answer the old reading gave",
  mismatches === 0 && calls > 1000 && hidden > 1000,
  `${mismatches} differ, ${calls} tool calls, ${hidden} hidden${firstMismatch ? `, first ${firstMismatch}` : ""}`
);

// 3. Long answer texts are read in linear time.
const timed: Array<[string, string]> = [
  ["a mark, 40000 spaces, a letter", "[Tool call:" + " ".repeat(40000) + "x"],
  ["a mark, 40000 spaces, a closing bracket", "[Tool call:" + " ".repeat(40000) + "]"],
  ["8000 marks with a letter and no closing bracket", "[Tool call:x".repeat(8000)],
];
for (const [name, text] of timed) {
  const t0 = performance.now();
  answer(text);
  const ms = performance.now() - t0;
  check(name, ms < 200, `${ms.toFixed(0)} ms for ${text.length} chars`);
}

if (failed) process.exitCode = 1;
