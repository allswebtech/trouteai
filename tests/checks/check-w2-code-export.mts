// Export Code: the Python snippet hands json.loads the request body exactly as JSON.stringify wrote
// it. It used a plain triple-quoted string, so Python turned the escapes of the JSON text (\n, \",
// \\, \u0001) into the characters themselves first, and a prompt of two lines gave a snippet that
// stops with a JSONDecodeError. The snippet is only parsed here (ast.parse), never run.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-code-export.mts
import { spawnSync } from "node:child_process";

const { exportCode } = await import("../../src/lib/playground/codeExport.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// Reads a snippet on stdin, finds the json.loads call without running anything, decodes its
// argument and prints the result as compact JSON (or the error).
const PY = [
  "import ast, json, sys",
  "tree = ast.parse(sys.stdin.read())",
  "arg = None",
  "for node in ast.walk(tree):",
  "    if isinstance(node, ast.Call) and getattr(node.func, 'attr', '') == 'loads':",
  "        arg = node.args[0].value",
  "try:",
  "    print(json.dumps(json.loads(arg), separators=(',', ':'), ensure_ascii=False))",
  "except Exception as e:",
  "    print('ERROR ' + type(e).__name__)",
].join("\n");

const python = spawnSync("python3", ["-I", "-c", "print(1)"], { encoding: "utf8" });
const hasPython = python.status === 0;

const states = [
  ["a one-line prompt", { prompt: "Hello there" }],
  ["a prompt of two lines", { prompt: "line one\nline two" }],
  ["a system prompt of two lines", { systemPrompt: "Be brief.\nAnswer in English." }],
  ["quotes and triple quotes", { prompt: 'say "hi" and """ end' }],
  ["backslashes", { prompt: "a path C:\\temp\\new and a \\ alone" }],
  ["a control character and a tab", { prompt: "bell \u0001 tab \t end" }],
  ["a prompt that ends in a backslash", { prompt: "ends with \\" }],
  ["non-ASCII text", { prompt: "café – 東京 – emoji 🎉" }],
] as const;

for (const [name, extra] of states) {
  const state = { endpoint: "chat.completions" as const, baseUrl: "http://localhost:1", ...extra };
  const snippet = exportCode(state, "python");
  const ts = exportCode(state, "typescript");
  const body = ts.slice(ts.indexOf("const body = ") + 13, ts.indexOf(";\n\nconst response"));
  const expected = JSON.stringify(JSON.parse(body));
  if (!hasPython) {
    check(`${name}: the body sits in a raw string`, snippet.includes('json.loads(r"""'));
    continue;
  }
  const run = spawnSync("python3", ["-I", "-c", PY], { input: snippet, encoding: "utf8" });
  const out = (run.stdout || "").trim();
  check(`${name}: the Python snippet decodes to the request body`, out === expected, out);
}

console.log(failed ? `${failed} failed` : "all passed");
