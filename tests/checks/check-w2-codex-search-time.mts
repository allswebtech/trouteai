// Responses tool-output compression on client text: the search-line test (codexResponses) runs
// in linear time and gives the same answer as the old expression. A tool output is split on
// "\n" only, so a lone "\r", U+2028 or U+2029 stays inside a line; with the m flag each of them
// is a line start, and `^\s*` rescanned the whole whitespace run from every one (quadratic).
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-codex-search-time.mts
import fs from "node:fs";

const { codexResponsesEngine } =
  await import("../../open-sse/services/compression/engines/codexResponses/index.ts");
const { adaptBodyForCompression } =
  await import("../../open-sse/services/compression/bodyAdapter.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const timeMs = (fn: () => unknown) => {
  const start = performance.now();
  fn();
  return performance.now() - start;
};
const BOUND_MS = 250;
let seed = 13;
const rand = (n: number) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed % n;
};
const fuzz = (parts: string[], count: number, maxParts = 14) =>
  Array.from({ length: count }, () =>
    Array.from({ length: 1 + rand(maxParts) }, () => parts[rand(parts.length)]).join("")
  );

// The expression as it was before the linear-time change, copied byte for byte.
const OLD_RE = /^\s*(?:[\w./-]+:\d+(?::\d+)?:|\d+(?::\d+)?[-:])\s*\S/m;

// The expression the module holds now, read from its source (it is not exported).
const moduleSource = fs.readFileSync(
  new URL("../../open-sse/services/compression/engines/codexResponses/index.ts", import.meta.url),
  "utf8"
);
const literal = moduleSource.match(/const SEARCH_LINE_RE = \/(.+)\/m;\n/);
check("codexResponses holds SEARCH_LINE_RE as one literal", literal !== null);
const CURRENT_RE = literal ? new RegExp(literal[1], "m") : OLD_RE;

{
  const inputs = [
    "src/a.ts:12: x",
    "  src/a.ts:12:3:x",
    "12:x",
    "12-x",
    "12:3- x",
    "x\r12: a",
    "x\u2028 a.ts:1: b",
    "\r\r a/b:2:\tc",
    "a.ts:1:",
    "a.ts:1: ",
    "a.ts:x: b",
    "\u00a0\r1:z",
    ...fuzz(
      [
        "\r",
        "\u2028",
        "\u2029",
        " ",
        "\t",
        "\u00a0",
        "﻿",
        "a",
        "Z",
        "_",
        "1",
        "23",
        ":",
        "-",
        ".",
        "/",
        "x",
        "a.ts:",
        "é",
      ],
      8000
    ),
  ];
  const diff = inputs.find((s) => CURRENT_RE.test(s) !== OLD_RE.test(s));
  const matched = inputs.filter((s) => OLD_RE.test(s)).length;
  check(
    `same answer as the old expression on ${inputs.length} lines`,
    diff === undefined && matched > 0,
    diff === undefined ? `old true on ${matched}` : JSON.stringify(diff)
  );
}

// Through the engine, as a Responses request whose tool output the client wrote.
const responsesBody = (output: string) => ({
  model: "example-model",
  input: [
    { type: "function_call", call_id: "call_1", name: "shell_run", arguments: "{}" },
    { type: "function_call_output", call_id: "call_1", output },
  ],
});
const runEngine = (output: string) => {
  const adapter = adaptBodyForCompression(responsesBody(output));
  const result = codexResponsesEngine.apply(adapter.body, { stepConfig: { enabled: true } });
  return adapter.restore(result.body) as { input: Array<Record<string, unknown>> };
};
for (const [label, text] of [
  ['40k of "\\r"', "\r".repeat(40000) + "x"],
  ["40k of U+2028", "\u2028".repeat(40000) + "x"],
  ['40k of "\\r "', "\r ".repeat(20000) + "x"],
] as const) {
  const ms = timeMs(() => runEngine(text));
  check(`codex-responses on ${label} under ${BOUND_MS} ms`, ms < BOUND_MS, `${ms.toFixed(1)} ms`);
}

// What a working client gets stays the same: a grep-style output is still grouped by file.
{
  const lines = Array.from(
    { length: 40 },
    (_, i) => `src/file${i % 4}.ts:${i + 1}: const value${i} = compute(${i});`
  );
  const output = runEngine(lines.join("\n")).input[1].output;
  check(
    "a grep-style tool output is still grouped by file",
    typeof output === "string" &&
      output.startsWith("src/file0.ts\nsrc/file0.ts:1: const value0 = compute(0);") &&
      output.length < lines.join("\n").length,
    JSON.stringify(String(output).slice(0, 80))
  );
}

process.exitCode = failed ? 1 : 0;
