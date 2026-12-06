// A provider's context-overflow error is reworded for the client's agent
// (open-sse/utils/contextOverflowError.ts) on the event loop. The token numbers are read with
// patterns that search ahead, so a long error text that repeats the start of such a sentence
// was searched once per repeat: the time grew with the square of its length. The numbers of a
// normal provider message are read as before. In-process, no server.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-overflow-work.mts
import {
  claudeOverflowMessage,
  toClaudeContextOverflowMessage,
} from "../../open-sse/utils/contextOverflowError.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// Normal provider messages keep their numbers.
check(
  "OpenAI message: the numbers are kept",
  toClaudeContextOverflowMessage(
    "This model's maximum context length is 128000 tokens. However, you requested 140000 tokens (100000 in the messages, 40000 in the completion)."
  ) ===
    "input length and `max_tokens` exceed context limit: 100000 + 40000 > 128000, decrease input length or `max_tokens` and try again"
);
check(
  "OpenRouter message: the numbers are kept",
  toClaudeContextOverflowMessage(
    "This endpoint's maximum context length is 200000 tokens. However, you requested about 250000 tokens (240000 of text input, 0 of tool input, 10000 in the output)."
  ) === "prompt is too long: 240000 tokens > 200000 maximum"
);
check(
  "Gemini message: the numbers are kept",
  claudeOverflowMessage(
    "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576)."
  ) === "prompt is too long: 1200000 tokens > 1048576 maximum"
);

// A long text that repeats the start of the OpenAI sentence and never finishes it.
for (const repeats of [16000, 32000]) {
  const text = "maximum context length is 1 tokens ".repeat(repeats);
  const t0 = Date.now();
  const out = toClaudeContextOverflowMessage(text);
  const ms = Date.now() - t0;
  check(
    `an error text of ${text.length} characters is reworded fast`,
    ms < 500 && out === "prompt is too long: the conversation is longer than this model accepts",
    `${ms} ms ${JSON.stringify(out)}`
  );
}

if (failed) process.exitCode = 1;
