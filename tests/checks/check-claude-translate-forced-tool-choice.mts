// A forced tool_choice sent to a Claude-format provider must name the same prefixed tool that
// the `tools` list declares, or Anthropic rejects the request. When the OAuth tool prefix is
// off (non-Claude backends) the names stay bare on both sides.
// No network: the request translator is called directly with made-up tools.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-forced-tool-choice.mts
import {
  CLAUDE_OAUTH_TOOL_PREFIX,
  openaiToClaudeRequest,
} from "../../open-sse/translator/request/openai-to-claude.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const tools = [
  { type: "function", function: { name: "get_time", description: "", parameters: { type: "object", properties: {} } } },
];
const base = (extra: any) => ({ messages: [{ role: "user", content: "hi" }], tools, ...extra });

// Prefix on (Claude OAuth default): declared tool and forced tool_choice carry the same name.
{
  const out = openaiToClaudeRequest(
    "claude-x",
    base({ tool_choice: { type: "function", function: { name: "get_time" } } }),
    false
  );
  const declared = (out.tools as any[])?.[0]?.name;
  const chosen = (out.tool_choice as any)?.name;
  check(
    "forced tool_choice name matches the prefixed declared tool",
    declared === CLAUDE_OAUTH_TOOL_PREFIX + "get_time" &&
      chosen === CLAUDE_OAUTH_TOOL_PREFIX + "get_time" &&
      declared === chosen,
    `declared=${declared} chosen=${chosen}`
  );
}

// An already-prefixed forced name is not double-prefixed.
{
  const out = openaiToClaudeRequest(
    "claude-x",
    base({ tool_choice: { type: "tool", name: CLAUDE_OAUTH_TOOL_PREFIX + "get_time" } }),
    false
  );
  check(
    "an already-prefixed forced name is left as-is",
    (out.tool_choice as any)?.name === CLAUDE_OAUTH_TOOL_PREFIX + "get_time",
    (out.tool_choice as any)?.name
  );
}

// Prefix off (non-Claude backend): both stay bare, so they still match.
{
  const out = openaiToClaudeRequest(
    "claude-x",
    base({ _disableToolPrefix: true, tool_choice: { type: "function", function: { name: "get_time" } } }),
    false
  );
  const declared = (out.tools as any[])?.[0]?.name;
  const chosen = (out.tool_choice as any)?.name;
  check(
    "prefix disabled keeps both names bare",
    declared === "get_time" && chosen === "get_time",
    `declared=${declared} chosen=${chosen}`
  );
}

// Non-forced choices still map through untouched.
{
  const req = openaiToClaudeRequest("claude-x", base({ tool_choice: "required" }), false);
  check(
    "tool_choice 'required' maps to a Claude any/required type, no name",
    (req.tool_choice as any)?.name === undefined && typeof (req.tool_choice as any)?.type === "string",
    JSON.stringify(req.tool_choice)
  );
  const auto = openaiToClaudeRequest("claude-x", base({ tool_choice: "auto" }), false);
  check("tool_choice 'auto' maps to type auto", (auto.tool_choice as any)?.type === "auto");
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
