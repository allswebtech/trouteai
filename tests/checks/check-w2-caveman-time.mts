// Caveman compression on client text: the protected-structure test (caveman.ts) runs in linear
// time and gives the same answer as the old expression. Three of its parts took quadratic time
// on text a client sends: a dotted name with no "(" after it ("a.a.a"), a name with no "(" after
// it ("1$1$1$"), and many line breaks before a line that is not a directive ("\n\n\n#x").
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-caveman-time.mts
import fs from "node:fs";

const { cavemanCompress } = await import("../../open-sse/services/compression/caveman.ts");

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
let seed = 7;
const rand = (n: number) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed % n;
};
const fuzz = (parts: string[], count: number, maxParts = 14) =>
  Array.from({ length: count }, () =>
    Array.from({ length: 1 + rand(maxParts) }, () => parts[rand(parts.length)]).join("")
  );

// The expression as it was before the linear-time change, copied byte for byte.
const OLD_RE =
  /```|~~~|`|https?:\/\/|\[[^\]\n]{1,1000}\]\([^)[ \t\n]{1,2000}(?:[ \t]+"[^"]{0,1000}")?\)|^#{1,6}\s+|^[ \t]*\|(?:[^|\n]{0,1000}\|){1,100}[ \t]*$|\$\$|\\\[|\\begin\{|^\s*#(?:set|show|let|import|include)\b|\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b|\bprocess\.env\.[A-Za-z_][A-Za-z0-9_]*\b|\$[A-Z_][A-Z0-9_]*\b|\b\d+(?:\.\d+){1,3}(?:[-+][A-Za-z0-9.-]+)?\b|\b[a-zA-Z_$][\w$]*(?:\.[a-zA-Z_$][\w$]*)+\(\)?|\b[A-Za-z_$][\w$]*[ \t]*\([^()\n]{0,1000}\)|(?:^|\s)(?:\.{0,2}\/[A-Za-z0-9_@./-]+|[A-Za-z]:\\[A-Za-z0-9_.\\/-]+)|\b(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|Error|Exception):[^\n]{0,1000}/im;
const OLD_PARTS = {
  directive: /^\s*#(?:set|show|let|import|include)\b/im,
  "dotted name": /\b[a-zA-Z_$][\w$]*(?:\.[a-zA-Z_$][\w$]*)+\(\)?/im,
  call: /\b[A-Za-z_$][\w$]*[ \t]*\([^()\n]{0,1000}\)/im,
};
// The old expression without one part: an input this answers false while OLD_RE answers true
// was decided by that part, so the comparison below really covers it.
const withoutPart = (part: RegExp) => {
  const source = OLD_RE.source.replace(`|${part.source}|`, "|");
  if (source === OLD_RE.source) throw new Error(`part not found: ${part.source}`);
  return new RegExp(source, "im");
};

// The expression the module holds now, read from its source (it is not exported).
const moduleSource = fs.readFileSync(
  new URL("../../open-sse/services/compression/caveman.ts", import.meta.url),
  "utf8"
);
const literal = moduleSource.match(/const PROTECTED_STRUCTURE_RE =\s*\/(.+)\/im;\n/);
check("caveman.ts holds PROTECTED_STRUCTURE_RE as one literal", literal !== null);
const CURRENT_RE = literal ? new RegExp(literal[1], "im") : OLD_RE;

const cases: Array<[keyof typeof OLD_PARTS, string[]]> = [
  [
    "directive",
    [
      "#set x",
      " \t#show y",
      "\n\n#let z",
      "\r\n #import a",
      "\u2028#include b",
      "\u00a0#set c",
      "\f#set d",
      "x\n  #set e",
      "x #set f",
      "#settle g",
      "#SET h",
      ...fuzz(
        [
          "\n",
          "\r",
          "\r\n",
          " ",
          "\t",
          "\f",
          "\u2028",
          "\u2029",
          "\u00a0",
          "\u3000",
          "#",
          "set",
          "Show",
          "let",
          "importx",
          "x",
          "S",
        ],
        6000
      ),
    ],
  ],
  [
    "dotted name",
    [
      "a.b(",
      "a.b()",
      "a.b (",
      "$.a(",
      "a.$(",
      "a.$$.c(",
      "x$.a(",
      "1a.b(",
      "a..b(",
      ".a.b(",
      "a.b.c.d.e(",
      ...fuzz(["a", "b", "Z", "$", "$", "1", ".", ".", "..", "(", ")", " ", "-", "é"], 6000),
    ],
  ],
  [
    "call",
    [
      "f()",
      "f (x)",
      "f\t(x)",
      "$ (x)",
      "1$(x)",
      "1(x)",
      "f(\n)",
      "f(a(b))",
      ...fuzz(["f", "x", "1", "$", "$", " ", "\t", "(", "(", ")", "\n", "é", "."], 6000),
    ],
  ],
];
for (const [label, inputs] of cases) {
  const rest = withoutPart(OLD_PARTS[label]);
  const diff = inputs.find((s) => CURRENT_RE.test(s) !== OLD_RE.test(s));
  const decided = inputs.filter((s) => OLD_RE.test(s) && !rest.test(s)).length;
  check(
    `same answer as the old expression on ${inputs.length} ${label} inputs`,
    diff === undefined && decided > 0,
    diff === undefined ? `${decided} decided by the ${label} part` : JSON.stringify(diff)
  );
}

// The test runs when the operator keeps no patterns of their own; the whole message goes
// through the public entry, as a request does.
const crafted: Array<[string, string]> = [
  ["a dotted name of 40k characters", "a.".repeat(20000) + "a 1"],
  ['40k of "1$"', "1$".repeat(20000) + " "],
  ["40k line breaks before #x", "\n".repeat(40000) + "#x1"],
  ['40k of " \\n" before x1', " \n".repeat(20000) + "x1"],
  ['40k of "$1." before (', "$1.".repeat(13000) + "$1("],
  ["a dotted call of 40k characters", "a.".repeat(20000) + "a("],
];
for (const [label, text] of crafted) {
  const ms = timeMs(() =>
    cavemanCompress(
      { messages: [{ role: "user", content: text }] },
      { enabled: true, preservePatterns: [] }
    )
  );
  check(`cavemanCompress on ${label} under ${BOUND_MS} ms`, ms < BOUND_MS, `${ms.toFixed(1)} ms`);
}

// What a working client gets stays the same: a call on a dotted name is still protected.
{
  const text =
    "Please make sure that you basically call client.users.list() before you really start the job.";
  const out = cavemanCompress(
    { messages: [{ role: "user", content: text }] },
    { enabled: true, preservePatterns: [] }
  );
  const content = String(
    (out.body as { messages: Array<{ content: string }> }).messages[0].content
  );
  check(
    "a dotted call in a message is kept as written",
    content.includes("client.users.list()") && content !== text,
    JSON.stringify(content)
  );
}

process.exitCode = failed ? 1 : 0;
