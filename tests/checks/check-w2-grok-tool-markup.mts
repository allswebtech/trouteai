// The tool calls of a Grok web answer (open-sse/executors/grok-web/tool-bridge.ts
// parseClientToolCallMarkup). They were found with /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g,
// which takes cubic time on an opening tag followed by a long run of spaces and no closing tag:
// 2 000 spaces blocked the server for seconds, 8 000 for minutes. Grok's answer controls that
// text, and a streamed answer with tools runs the search again after every piece. Each case: the
// same tool calls as the old expression on edge cases and random answers, and the long crafted
// answer finishes under a bound. Run from the repository root:
//   sh tests/checks/run.sh check-w2-grok-tool-markup.mts
import {
  adaptArgumentsToDeclaredTool,
  buildGrokToolRegistry,
  normalizeArbitraryToolArguments,
  parseClientToolCallMarkup,
  semanticToolKey,
  type GrokToolRegistry,
  type OpenAIToolCall,
} from "../../open-sse/executors/grok-web/tool-bridge.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}
const BOUND_MS = 250;

// The old search, kept here as the reference for the result.
function oldParse(text: string, toolRegistry: GrokToolRegistry): OpenAIToolCall[] | null {
  if (!toolRegistry.enabled || !text.includes("<tool_call>")) return null;
  const calls: OpenAIToolCall[] = [];
  const re = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g;
  for (const match of text.matchAll(re)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(match[1]);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    const record = parsed as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name.trim() : "";
    if (!name || !toolRegistry.toolsByName.has(name)) continue;
    const rawArgs = normalizeArbitraryToolArguments(record.arguments);
    const args = adaptArgumentsToDeclaredTool(name, rawArgs, toolRegistry, "clientTool", {
      preserveUnknownArgs: true,
    });
    if (toolRegistry.executedToolKeys.has(semanticToolKey(name, args))) continue;
    calls.push({
      id:
        typeof record.id === "string" && record.id.trim()
          ? record.id.trim()
          : `call_${crypto.randomUUID()}`,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    });
  }
  return calls.length > 0 ? calls : null;
}

const registry = buildGrokToolRegistry({
  tools: [
    {
      type: "function",
      function: {
        name: "shop",
        description: "Look up an item",
        parameters: { type: "object", properties: { a: { type: "number" } } },
      },
    },
  ],
  messages: [{ role: "user", content: "Find the item" }],
});
// Calls without an id get a random one; compare them by shape.
const shape = (calls: OpenAIToolCall[] | null) =>
  JSON.stringify(calls).replace(/call_[0-9a-f-]{36}/g, "call_X");

const callA = '{"name":"shop","id":"c1","arguments":{"a":1}}';
const callB = '{"name":"shop","arguments":"{\\"a\\":2}"}';
const edges = [
  `<tool_call>${callA}</tool_call>`,
  `Plan first.\n<tool_call>\n  ${callA}\n</tool_call>\nthen more`,
  `<tool_call>${callA}</tool_call><tool_call>${callB}</tool_call>`,
  `<tool_call>${callA}<tool_call>${callB}</tool_call>`,
  `<tool_call>${callA}`,
  `<tool_call> ﻿${callA} </tool_call>`,
  `<tool_call></tool_call>`,
  `<tool_call>   </tool_call>`,
  `<tool_call>{"name":"other"}</tool_call>`,
  `<tool_call>not json</tool_call><tool_call>${callA}</tool_call>`,
  `</tool_call><tool_call>${callA}</tool_call></tool_call>`,
  `<TOOL_CALL>${callA}</TOOL_CALL>`,
  "no tool call at all",
];
for (const text of edges) {
  const got = shape(parseClientToolCallMarkup(text, registry));
  const want = shape(oldParse(text, registry));
  check(`same calls as before for ${JSON.stringify(text).slice(0, 70)}`, got === want, got);
}

// A small seeded random source, so a failure can be repeated.
let seed = 5;
const rand = (n: number) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed % n;
};
const parts = [
  "<tool_call>",
  "</tool_call>",
  " ",
  "\n",
  "\t",
  " ",
  callA,
  callB,
  '{"name":"shop","id":"c3"}',
  '{"name":"other","id":"c4"}',
  "x",
  "<tool_call",
  "{",
];
let mismatches = 0;
let firstMismatch = "";
for (let i = 0; i < 3000; i++) {
  const text = Array.from({ length: 1 + rand(10) }, () => parts[rand(parts.length)]).join("");
  if (shape(parseClientToolCallMarkup(text, registry)) !== shape(oldParse(text, registry))) {
    mismatches++;
    if (!firstMismatch) firstMismatch = JSON.stringify(text);
  }
}
check("same calls as before for 3000 random answers", mismatches === 0, firstMismatch);

const crafted = "<tool_call>" + " ".repeat(2000) + "x";
const start = performance.now();
const result = parseClientToolCallMarkup(crafted, registry);
const ms = performance.now() - start;
check(
  `an opening tag and 2000 spaces without a closing tag take under ${BOUND_MS} ms`,
  ms < BOUND_MS && result === null,
  `${ms.toFixed(1)} ms`
);

process.exit(failed > 0 ? 1 : 0);
