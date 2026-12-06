// The auto-pipeline reads the reflect stage's answer (src/domain/pipeline.ts parseReflectJson):
// the same verdicts as before, and a long answer is read in linear time.
// Run from the repository root, with a throwaway data folder:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-reflect-parse.mts
import { parseReflectJson } from "../../src/domain/pipeline.ts";

let n = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  n++;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// Verdicts (unchanged).
check("bare pass", same(parseReflectJson('{"status":"pass","confirmation":"ok"}'), { status: "pass", confirmation: "ok" }));
check(
  "pass with words around it",
  same(parseReflectJson('Here it is: {"status":"pass","confirmation":"fine"} done'), {
    status: "pass",
    confirmation: "fine",
  })
);
check(
  "fail in a json block",
  same(parseReflectJson('```json\n{"status":"fail","issues":["a"],"corrected":"b"}\n```'), {
    status: "fail",
    issues: ["a"],
    corrected: "b",
  })
);
check(
  "fail in a plain block",
  same(parseReflectJson('```\n{"status":"fail","issues":[],"corrected":""}\n```'), {
    status: "fail",
    issues: [],
    corrected: "",
  })
);
check(
  "object with braces inside its text",
  same(parseReflectJson('x {"status":"fail","issues":["use {a}"],"corrected":"f() {}"} y'), {
    status: "fail",
    issues: ["use {a}"],
    corrected: "f() {}",
  })
);
check("two objects: not one verdict", parseReflectJson('{"status":"pass"} and {"confirmation":"x"}') === null);
check("no braces", parseReflectJson("looks good to me") === null);
check("a closing brace before the opening one", parseReflectJson('} {"status":"pass","confirmation":"k"}') !== null);
check("only an opening block", parseReflectJson('```json {"status":"pass","confirmation":"k"}') !== null);
check("empty", parseReflectJson("") === null);

// Long answers: a model may write tens of thousands of braces or spaces.
function timed(label: string, text: string, limitMs: number) {
  const start = performance.now();
  parseReflectJson(text);
  const ms = performance.now() - start;
  check(`${label}: read in under ${limitMs} ms`, ms < limitMs, `${ms.toFixed(1)} ms`);
}
timed("60000 open braces", "{".repeat(60_000), 300);
timed("an open block then 60000 spaces", "```" + " ".repeat(60_000), 300);
timed("an open block, 60000 spaces, then a word", "```" + " ".repeat(60_000) + "x", 300);
timed("60000 braces after a closed block start", "```json" + "{".repeat(60_000), 300);

console.log(`${n - failed}/${n} passed`);
process.exit(failed > 0 ? 1 : 0);
