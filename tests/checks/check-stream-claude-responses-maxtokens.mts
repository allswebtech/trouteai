// A Claude-format request targeting a Responses-only model keeps its max_tokens output cap:
// sanitizeChatRequestBody must not rename max_tokens -> max_output_tokens for a Claude source,
// because claude-to-openai reads max_tokens and the Responses normaliser renames it later.
// OpenAI-shaped sources keep the existing rename. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-stream-claude-responses-maxtokens.mts
import { sanitizeChatRequestBody } from "../../open-sse/handlers/chatCore/sanitization.ts";
import { FORMATS } from "../../open-sse/translator/formats.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// Claude source -> Responses target: the cap stays on max_tokens.
{
  const out = sanitizeChatRequestBody({ max_tokens: 500 }, FORMATS.CLAUDE, FORMATS.OPENAI_RESPONSES);
  check(
    "claude -> responses: max_tokens kept, no premature rename",
    out.max_tokens === 500 && out.max_output_tokens === undefined,
    JSON.stringify(out)
  );
}

// OpenAI source -> Responses target: the existing rename still applies.
{
  const out = sanitizeChatRequestBody({ max_tokens: 500 }, FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES);
  check(
    "openai -> responses: max_tokens renamed to max_output_tokens",
    out.max_output_tokens === 500 && out.max_tokens === undefined,
    JSON.stringify(out)
  );
}

// Claude source -> non-Responses target: token fields untouched.
{
  const out = sanitizeChatRequestBody({ max_tokens: 500 }, FORMATS.CLAUDE, FORMATS.OPENAI);
  check(
    "claude -> openai: max_tokens untouched",
    out.max_tokens === 500 && out.max_output_tokens === undefined,
    JSON.stringify(out)
  );
}

if (failed > 0) {
  console.log(`FAIL  ${failed} claude->responses max_tokens check(s) failed`);
  process.exit(1);
}
console.log("PASS  check-stream-claude-responses-maxtokens");
