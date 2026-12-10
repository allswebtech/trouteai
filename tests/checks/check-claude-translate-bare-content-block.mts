// An OpenAI-format message whose `content` is one bare block object (not an array) must not
// lose its text when translated to Claude. Some clients send `content: {type:"text",text:...}`.
// No network: the request translator and the string normalizer are called directly.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-bare-content-block.mts
import {
  normalizeContentToString,
  openaiToClaudeRequest,
} from "../../open-sse/translator/request/openai-to-claude.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const firstText = (content: any): string | undefined =>
  Array.isArray(content) ? content.find((b) => b?.type === "text")?.text : undefined;

// normalizeContentToString: a bare block object keeps its text; arrays and strings unchanged.
check(
  "normalize: bare text block keeps its text",
  normalizeContentToString({ type: "text", text: "hi" } as any) === "hi"
);
check(
  "normalize: array of text blocks joins on newlines",
  normalizeContentToString([
    { type: "text", text: "a" },
    { type: "text", text: "b" },
  ]) === "a\nb"
);
check("normalize: plain string unchanged", normalizeContentToString("plain") === "plain");
check("normalize: empty/nullish is empty string", normalizeContentToString(null) === "");

// Request translation: a user message with a bare content block keeps its text as a Claude
// text block instead of becoming an empty turn.
{
  const out = openaiToClaudeRequest(
    "claude-x",
    { messages: [{ role: "user", content: { type: "text", text: "hello there" } }] },
    false
  );
  check(
    "request: bare user content block becomes a Claude text block",
    firstText(out.messages[0]?.content) === "hello there",
    JSON.stringify(out.messages[0]?.content)
  );
}

// The ordinary array form still works unchanged.
{
  const out = openaiToClaudeRequest(
    "claude-x",
    { messages: [{ role: "user", content: [{ type: "text", text: "arr form" }] }] },
    false
  );
  check(
    "request: array user content still translated",
    firstText(out.messages[0]?.content) === "arr form",
    JSON.stringify(out.messages[0]?.content)
  );
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
