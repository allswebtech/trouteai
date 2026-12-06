// Non-streaming Gemini / Antigravity answers translated for a client: the textual
// "[Tool call: name]\nArguments: {...}" form is read in linear time. The old expression backtracked
// over runs of spaces: one answer text with 80,000 spaces after the arguments held the one process
// for seconds. The result stays the same as the old expression's on every input checked.
// Pure translation; no server, no network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-translator-tool-text.mts
process.on("warning", () => {});
const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { translateNonStreamingResponse } =
  await import("../../open-sse/handlers/responseTranslator.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const { containsTextualToolCallMarker } = await import("../../open-sse/utils/textualToolCall.ts");

type Outcome = { tool: { name: string; args: string } | null; content: unknown };

const translate = (text: string): Outcome => {
  const body = { candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }] };
  const r = translateNonStreamingResponse(body, FORMATS.GEMINI, FORMATS.OPENAI) as Record<string, any>;
  const message = r?.choices?.[0]?.message ?? {};
  const call = message.tool_calls?.[0];
  return {
    tool: call ? { name: call.function.name, args: call.function.arguments } : null,
    content: message.content,
  };
};

// The old reading, kept here as the reference.
const OLD = /^[\s\S]*?\[Tool call:\s*([^\]\n]+)\]\s*\nArguments:\s*([\s\S]+?)\s*$/;
const referenceTool = (text: string) => {
  const normalized = text.replace(/[​-‍﻿]/g, "");
  const match = normalized.match(OLD);
  if (!match) return null;
  const name = match[1]?.trim();
  const rawArgs = match[2]?.trim();
  if (!name || !rawArgs) return null;
  try {
    let args = JSON.parse(rawArgs);
    if (typeof args === "string") {
      const trimmed = args.trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) args = JSON.parse(trimmed);
    }
    if (args && typeof args === "object" && !Array.isArray(args)) {
      return { name, args: JSON.stringify(args || {}) };
    }
  } catch {}
  return null;
};
const reference = (text: string): Outcome => {
  const tool = referenceTool(text);
  // With a tool call the message carries no content field at all.
  if (tool) return { tool, content: undefined };
  return { tool: null, content: containsTextualToolCallMarker(text) ? "" : text };
};
const same = (a: Outcome, b: Outcome) => JSON.stringify(a) === JSON.stringify(b);

// 1. The usual forms still give the same tool call.
const usual: Array<[string, string, string]> = [
  ['[Tool call: read_file]\nArguments: {"path":"a.txt"}', "read_file", '{"path":"a.txt"}'],
  ['(empty)[Tool call: grep ]\n  \nArguments:   {"q":"x"}  \n', "grep", '{"q":"x"}'],
  ['[Tool call: shop_find]\nArguments: "{\\"id\\":7}"', "shop_find", '{"id":7}'],
];
for (const [text, name, args] of usual) {
  const got = translate(text);
  check(
    `tool call read from ${JSON.stringify(text.slice(0, 28))}`,
    got.tool?.name === name && got.tool?.args === args && same(got, reference(text)),
    JSON.stringify(got.tool)
  );
}
{
  const got = translate("plain answer text");
  check("plain text stays text", got.tool === null && got.content === "plain answer text");
}

// 2. Same result as the old expression on random texts built near the form.
const any = ["[Tool call:", "]", "\n", " ", "\t", "\r", "Arguments:", "x", "{}", '{"a":1}', "[", ":", "​", "y z", "\n\n", "﻿"];
const spaces = ["", " ", "  ", "\n", " \n", "\n ", "\t", "\r\n", " "];
const names = ["", "a", " a ", "read_file", "x y", "a\nb", "\n", " ", "[", ":", "a]"];
const args = ["", "{}", '{"p":"q"}', "[1]", "x", "  ", '{"a":', "{}\n", "{} z", '"{\\"b\\":2}"'];
let seed = 0x2545f491;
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
  const got = translate(text);
  const want = reference(text);
  if (want.tool) toolCases++;
  if (!same(got, want)) {
    mismatches++;
    if (!firstMismatch) firstMismatch = JSON.stringify(text);
  }
}
check(
  "20000 random texts translated as with the old expression, many with a tool call",
  mismatches === 0 && toolCases > 1000,
  `${mismatches} differ, ${toolCases} with a tool call${firstMismatch ? `, first ${firstMismatch}` : ""}`
);

// 3. Long answer texts are read in linear time.
const timed = (name: string, text: string) => {
  const t0 = performance.now();
  translate(text);
  const ms = performance.now() - t0;
  check(name, ms < 150, `${ms.toFixed(0)} ms for ${text.length} chars`);
};
timed("80000 spaces after the arguments", "[Tool call: x]\nArguments: {}" + " ".repeat(80000) + "a");
timed("8000 marks with no closing bracket", "[Tool call:".repeat(8000));
timed("20000 spaces in a name with no closing bracket", "[Tool call:" + " ".repeat(20000));

if (failed) process.exitCode = 1;
