// The Responses -> Chat stream translator (open-sse/translator/response/openai-responses.ts):
// the usage a Responses upstream reports on response.completed reaches a Chat or Claude client
// with the cached part counted once (OpenAI's input_tokens already holds it), and usage in the
// Messages API's shape is added up as before. No network: the translators are called directly.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-responses-usage.mts
import { openaiResponsesToOpenAIResponse } from "../../open-sse/translator/response/openai-responses.ts";
import { openaiToClaudeResponse } from "../../open-sse/translator/response/openai-to-claude.ts";
import { initState } from "../../open-sse/translator/index.ts";
import { FORMATS } from "../../open-sse/translator/formats.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
// ---- Responses upstream -> Chat / Claude client: usage ----

function chatUsage(usage: Record<string, unknown>) {
  const state: any = initState(FORMATS.OPENAI);
  openaiResponsesToOpenAIResponse(
    { type: "response.created", response: { id: "resp_1", model: "fake-model" } },
    state
  );
  openaiResponsesToOpenAIResponse({ type: "response.output_text.delta", delta: "OK" }, state);
  const out = openaiResponsesToOpenAIResponse(
    { type: "response.completed", response: { id: "resp_1", output: [], usage } },
    state
  );
  const final = Array.isArray(out) ? out[out.length - 1] : out;
  return final?.usage;
}

// OpenAI's Responses usage: input_tokens counts every prompt token; cached_tokens is a part of it.
{
  const u = chatUsage({
    input_tokens: 1000,
    input_tokens_details: { cached_tokens: 800 },
    output_tokens: 10,
    total_tokens: 1010,
  });
  check(
    "OpenAI Responses usage: prompt_tokens is input_tokens, the cached part counted once",
    u?.prompt_tokens === 1000 && u?.total_tokens === 1010,
    JSON.stringify(u)
  );
  check(
    "OpenAI Responses usage: cached_tokens kept",
    u?.prompt_tokens_details?.cached_tokens === 800
  );

  // The same answer through the Claude writer: input_tokens without the cached part.
  const cs: any = initState(FORMATS.CLAUDE);
  openaiToClaudeResponse(
    {
      id: "chatcmpl-1",
      model: "fake-model",
      choices: [{ index: 0, delta: { content: "OK" }, finish_reason: null }],
    },
    cs
  );
  const ev = openaiToClaudeResponse(
    {
      id: "chatcmpl-1",
      model: "fake-model",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: u,
    },
    cs
  );
  const md = (ev || []).find((e: any) => e.type === "message_delta");
  check(
    "OpenAI Responses usage to a Claude client: input_tokens 200, cache_read 800",
    md?.usage?.input_tokens === 200 && md?.usage?.cache_read_input_tokens === 800,
    JSON.stringify(md?.usage)
  );
}

// Unchanged: usage in the Messages API's shape (cache figures beside input_tokens) is added up.
{
  const u = chatUsage({
    input_tokens: 200,
    cache_read_input_tokens: 800,
    cache_creation_input_tokens: 50,
    output_tokens: 10,
  });
  check(
    "Messages-shaped usage on response.completed: prompt_tokens adds the cache figures",
    u?.prompt_tokens === 1050 && u?.prompt_tokens_details?.cached_tokens === 800,
    JSON.stringify(u)
  );
  const plain = chatUsage({ input_tokens: 7, output_tokens: 3 });
  check(
    "usage without a cache: unchanged",
    plain?.prompt_tokens === 7 && plain?.total_tokens === 10
  );
}

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
