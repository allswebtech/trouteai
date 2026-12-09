// Gemini/Antigravity function responses with a falsy primitive result (0, false, "") must keep
// that value instead of falling back to the wrapper object. No network.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-b-fn-response-falsy.mts
import { geminiToOpenAIRequest } from "../../open-sse/translator/request/gemini-to-openai.ts";
import { antigravityToOpenAIRequest } from "../../open-sse/translator/request/antigravity-to-openai.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// A full paired history (call then response); antigravity drops an unpaired leading response.
const bodyWith = (response: unknown) => ({
  contents: [
    { role: "user", parts: [{ text: "hi" }] },
    { role: "model", parts: [{ functionCall: { id: "c1", name: "f", args: {} } }] },
    { role: "user", parts: [{ functionResponse: { id: "c1", name: "f", response } }] },
  ],
});

const toolContent = (out: any): string | undefined => {
  const msg = (out.messages || []).find((m: any) => m.role === "tool");
  return msg?.content;
};

for (const [label, fn] of [
  ["gemini", geminiToOpenAIRequest],
  ["antigravity", antigravityToOpenAIRequest],
] as const) {
  check(`${label}: result 0 preserved`, toolContent(fn("m", bodyWith({ result: 0 }), false)) === "0");
  check(
    `${label}: result false preserved`,
    toolContent(fn("m", bodyWith({ result: false }), false)) === "false"
  );
  check(
    `${label}: result "" preserved`,
    toolContent(fn("m", bodyWith({ result: "" }), false)) === '""'
  );
  // A normal object result is still serialized whole.
  check(
    `${label}: object result serialized`,
    toolContent(fn("m", bodyWith({ result: { ok: 1 } }), false)) === '{"ok":1}'
  );
  // No `result` key: the whole response is used.
  check(
    `${label}: no result key uses response`,
    toolContent(fn("m", bodyWith({ value: 7 }), false)) === '{"value":7}'
  );
}

write(failed ? `\nFAIL  ${failed} check(s) failed` : "\nPASS  all function-response falsy checks");
process.exit(failed ? 1 : 0);
