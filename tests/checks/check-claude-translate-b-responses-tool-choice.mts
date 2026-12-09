// Responses -> Chat: a neutral tool_choice with no tools is dropped, a forced one is kept.
// No network.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-b-responses-tool-choice.mts
import { openaiResponsesToOpenAIRequest } from "../../open-sse/translator/request/openai-responses.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const run = (tool_choice: unknown, tools?: unknown) =>
  openaiResponsesToOpenAIRequest(
    "openai/gpt",
    { input: [{ type: "message", role: "user", content: "hi" }], tool_choice, tools },
    false,
    {}
  ) as any;

// No tools + neutral choice -> dropped.
check('no tools + "auto" -> tool_choice removed', run("auto").tool_choice === undefined);
check('no tools + "none" -> tool_choice removed', run("none").tool_choice === undefined);

// No tools + a forced string choice -> kept, so the upstream error stays visible.
check('no tools + "required" -> tool_choice kept', run("required").tool_choice === "required");

// With a real function tool, neutral choice is kept.
{
  const out = run("auto", [
    { type: "function", name: "f", parameters: { type: "object", properties: {} } },
  ]);
  check('tools present + "auto" -> tool_choice kept', out.tool_choice === "auto");
}

write(failed ? `\nFAIL  ${failed} check(s) failed` : "\nPASS  all responses tool_choice checks");
process.exit(failed ? 1 : 0);
