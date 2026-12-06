// Gemini / Antigravity buffered answers: the "[Tool call: name]\nArguments: {...}" text some models
// send instead of a native function call is read in linear time. The old expression backtracked
// over runs of spaces: an answer text with 80,000 spaces after the arguments held the one process
// for seconds. The result stays the same as the old expression's on every input checked.
// Pure parsing; no server, no network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-gemini-tool-text.mts
process.on("warning", () => {});
const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { parseSSEToGeminiResponse } =
  await import("../../open-sse/handlers/sseParser/geminiResponse.ts");

const sse = (text: string) =>
  "data: " +
  JSON.stringify({ response: { candidates: [{ content: { parts: [{ text }] } }] } }) +
  "\n\n";

type Outcome = { tool: { name: string; args: string } | null; text: string | null };

const parse = (text: string): Outcome => {
  const r = parseSSEToGeminiResponse(sse(text), "m") as Record<string, any> | null;
  const message = r?.choices?.[0]?.message;
  const call = message?.tool_calls?.[0];
  return {
    tool: call ? { name: call.function.name, args: call.function.arguments } : null,
    text: message?.content ?? null,
  };
};

// The old reading, kept here as the reference.
const OLD = /^[\s\S]*?\[Tool call:\s*([^\]\n]+)\]\s*\nArguments:\s*([\s\S]+?)\s*$/;
const strip = (v: unknown) => (typeof v === "string" ? v.replace(/[​-‍﻿]/g, "") : v);
const reference = (text: string): Outcome => {
  const normalized = text.replace(/[​-‍﻿]/g, "");
  const match = normalized.match(OLD);
  let tool: Outcome["tool"] = null;
  if (match) {
    const name = match[1]?.trim();
    const rawArgs = match[2]?.trim();
    if (name && rawArgs) {
      try {
        tool = { name, args: JSON.stringify(strip(JSON.parse(rawArgs)) || {}) };
      } catch {
        tool = null;
      }
    }
  }
  return tool ? { tool, text: null } : { tool: null, text: text || null };
};

const same = (a: Outcome, b: Outcome) => JSON.stringify(a) === JSON.stringify(b);

// 1. The usual forms still give the same tool call.
const usual: Array<[string, string, string]> = [
  ['[Tool call: read_file]\nArguments: {"path":"a.txt"}', "read_file", '{"path":"a.txt"}'],
  ['Let me look.\n[Tool call:  grep ]\n  \nArguments:   {"q":"x"}  \n', "grep", '{"q":"x"}'],
  ['[Tool call:\n  list_dir]\nArguments: {}', "list_dir", "{}"],
  ["(empty)[Tool call: shop_search]\r\nArguments: [1,2]", "shop_search", "[1,2]"],
];
for (const [text, name, args] of usual) {
  const got = parse(text);
  check(
    `tool call read from ${JSON.stringify(text.slice(0, 28))}`,
    got.tool?.name === name && got.tool?.args === args && same(got, reference(text)),
    JSON.stringify(got.tool)
  );
}
for (const text of ["[Tool call: x]Arguments: {}", "[Tool call: ]\nArguments: {}", "plain text"]) {
  const got = parse(text);
  check(`no tool call in ${JSON.stringify(text)}`, got.tool === null && same(got, reference(text)));
}

// 2. Same result as the old expression on random texts built near the form: each slot of
// "[Tool call: name]\nArguments: {...}" is left out, kept or filled with other pieces.
const any = ["[Tool call:", "]", "\n", " ", "\t", "\r", "Arguments:", "x", "{}", '{"a":1}', "[", ":", "​", "y z", "\n\n", "﻿"];
const spaces = ["", " ", "  ", "\n", " \n", "\n ", "\t", "\r\n", " "];
const names = ["", "a", " a ", "read_file", "x y", "a\nb", "\n", " ", "[", ":", "a]"];
const args = ["", "{}", '{"p":"q"}', "[1]", "x", "  ", '{"a":', "{}\n", "{} z"];
// A 32-bit xorshift: exact in JavaScript numbers, so every slot really varies.
let seed = 0x9e3779b9;
const rand = (n: number) => {
  seed = (seed ^ (seed << 13)) >>> 0;
  seed = (seed ^ (seed >>> 17)) >>> 0;
  seed = (seed ^ (seed << 5)) >>> 0;
  return seed % n;
};
const pick = (list: string[]) => list[rand(list.length)];
const noise = () => (rand(4) === 0 ? pick(any) : "");
const nearForm = () =>
  noise() +
  (rand(8) ? "[Tool call:" : pick(any)) +
  pick(spaces) +
  pick(names) +
  noise() +
  (rand(8) ? "]" : pick(any)) +
  pick(spaces) +
  (rand(6) ? "\n" : pick(any)) +
  (rand(8) ? "Arguments:" : pick(any)) +
  pick(spaces) +
  pick(args) +
  pick(spaces) +
  noise();
let mismatches = 0;
let firstMismatch = "";
let toolCases = 0;
for (let i = 0; i < 20000; i++) {
  let text = "";
  if (i % 4 === 0) {
    const count = 1 + rand(14);
    for (let j = 0; j < count; j++) text += pick(any);
  } else {
    text = nearForm();
    if (rand(3) === 0) text += nearForm();
  }
  const got = parse(text);
  const want = reference(text);
  if (want.tool) toolCases++;
  if (!same(got, want)) {
    mismatches++;
    if (!firstMismatch) firstMismatch = JSON.stringify(text);
  }
}
check(
  "20000 random texts read as the old expression read them, many with a tool call",
  mismatches === 0 && toolCases > 1000,
  `${mismatches} differ, ${toolCases} with a tool call${firstMismatch ? `, first ${firstMismatch}` : ""}`
);

// 3. Long answer texts are read in linear time.
const timed = (name: string, text: string) => {
  const t0 = performance.now();
  parse(text);
  const ms = performance.now() - t0;
  check(name, ms < 150, `${ms.toFixed(0)} ms for ${text.length} chars`);
};
timed("80000 spaces after the arguments", "[Tool call: x]\nArguments: {}" + " ".repeat(80000) + "a");
timed("8000 marks with no closing bracket", "[Tool call:".repeat(8000));
timed("20000 spaces in a name with no closing bracket", "[Tool call:" + " ".repeat(20000));
timed(
  "4000 marks, each with a bracket and no arguments",
  "[Tool call: a]\n".repeat(4000) + "Arguments"
);

if (failed) process.exitCode = 1;
