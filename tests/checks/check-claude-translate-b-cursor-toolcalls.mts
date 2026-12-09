// The cursor request translator must not crash when an assistant message carries a non-array
// `tool_calls` (some clients send an object or null). No network.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-b-cursor-toolcalls.mts
import { buildCursorRequest } from "../../open-sse/translator/request/openai-to-cursor.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// A non-array tool_calls would make `for (const tc of msg.tool_calls)` throw before the guard.
for (const bad of [{ not: "array" }, "oops", 5, true] as unknown[]) {
  let threw = false;
  try {
    buildCursorRequest(
      "m",
      { messages: [{ role: "assistant", tool_calls: bad, content: "hi" }] },
      false,
      {}
    );
  } catch {
    threw = true;
  }
  check(`non-array tool_calls (${JSON.stringify(bad)}) does not throw`, !threw);
}

// A real tool_calls array still converts without error.
{
  let threw = false;
  try {
    buildCursorRequest(
      "m",
      {
        messages: [
          {
            role: "assistant",
            tool_calls: [{ id: "c1", function: { name: "f", arguments: "{}" } }],
            content: "",
          },
        ],
      },
      false,
      {}
    );
  } catch {
    threw = true;
  }
  check("real tool_calls array still converts", !threw);
}

write(failed ? `\nFAIL  ${failed} check(s) failed` : "\nPASS  all cursor tool_calls checks");
process.exit(failed ? 1 : 0);
