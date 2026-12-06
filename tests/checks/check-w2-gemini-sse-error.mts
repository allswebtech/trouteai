// The OpenAI -> Gemini SSE writer of the /v1beta route (open-sse/translator/response/
// openai-to-gemini-sse.ts): an answer that fails inside the stream reaches a Gemini client as
// Gemini's error object ({"error": {code, message, status}}), never as a candidate with
// finishReason STOP, which a client takes for a whole answer. The frames fed in are the ones the
// stream pipeline writes for a Chat client (contextOverflowError.ts). Answers that end normally
// are as before. No network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-gemini-sse-error.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { transformOpenAISSEToGeminiSSE } =
  await import("../../open-sse/translator/response/openai-to-gemini-sse.ts");
const { inbandStreamErrorFrame, contextOverflowStreamFrame } =
  await import("../../open-sse/utils/contextOverflowError.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const chunk = (delta: Record<string, unknown>, finish: string | null = null, extra = {}) =>
  `data: ${JSON.stringify({
    id: "chatcmpl-fake",
    object: "chat.completion.chunk",
    created: 1,
    model: "fake-model",
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...extra,
  })}\n\n`;

async function geminiEvents(sse: string) {
  const upstream = new Response(sse, { headers: { "content-type": "text/event-stream" } });
  const text = await transformOpenAISSEToGeminiSSE(upstream, "gemini-fake").text();
  return text
    .split("\r\n\r\n")
    .filter((s) => s.startsWith("data: "))
    .map((s) => JSON.parse(s.slice(6)));
}
const finishes = (events: any[]) =>
  events.map((e) => e?.candidates?.[0]?.finishReason).filter(Boolean);
const errors = (events: any[]) => events.filter((e) => e?.error);

// ---- a failure after some text ----
{
  const frame = inbandStreamErrorFrame("openai", {
    status: 502,
    code: "stream_early_eof",
    message: "The upstream stream ended before the answer was complete.",
  });
  const events = await geminiEvents(chunk({ role: "assistant", content: "Half" }) + frame);
  check(
    "a failure inside the stream: no finishReason STOP",
    finishes(events).length === 0,
    JSON.stringify(finishes(events))
  );
  const err = errors(events)[0]?.error;
  check(
    "a failure inside the stream: one Gemini error object with a 5xx code and the message",
    errors(events).length === 1 &&
      err?.code >= 500 &&
      err?.code <= 599 &&
      typeof err?.status === "string" &&
      err?.message === "The upstream stream ended before the answer was complete.",
    JSON.stringify(errors(events))
  );
  check(
    "the text before the failure still arrives",
    events[0]?.candidates?.[0]?.content?.parts?.[0]?.text === "Half"
  );
}
{
  const frame = inbandStreamErrorFrame("openai", { status: 429, message: "Too many requests." });
  const events = await geminiEvents(chunk({ content: "x" }) + frame);
  const err = errors(events)[0]?.error;
  check(
    "a rate limit inside the stream: code 429, RESOURCE_EXHAUSTED",
    err?.code === 429 && err?.status === "RESOURCE_EXHAUSTED" && finishes(events).length === 0,
    JSON.stringify(events.slice(1))
  );
}
{
  const frame = contextOverflowStreamFrame("openai", {
    code: "context_length_exceeded",
    message: "prompt is too long: 250000 tokens > 200000 maximum",
  });
  const events = await geminiEvents(chunk({ content: "x" }) + String(frame) + "data: [DONE]\n\n");
  const err = errors(events)[0]?.error;
  check(
    "a too-long prompt inside the stream: code 400, INVALID_ARGUMENT, the message kept",
    err?.code === 400 &&
      err?.status === "INVALID_ARGUMENT" &&
      /prompt is too long/.test(err?.message),
    JSON.stringify(events.slice(1))
  );
}

// ---- unchanged ----
{
  const events = await geminiEvents(
    chunk({ role: "assistant", content: "Hello" }) +
      chunk({}, "stop", { usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } }) +
      "data: [DONE]\n\n"
  );
  check(
    "unchanged: a normal answer ends with STOP and its usage, no error",
    JSON.stringify(finishes(events)) === '["STOP"]' &&
      errors(events).length === 0 &&
      events[1]?.usageMetadata?.totalTokenCount === 4,
    JSON.stringify(events)
  );
}
{
  const events = await geminiEvents(
    chunk({ content: "Hel" }) + chunk({}, "length") + "data: [DONE]\n\n"
  );
  check(
    "unchanged: length gives MAX_TOKENS",
    JSON.stringify(finishes(events)) === '["MAX_TOKENS"]'
  );
}
{
  const events = await geminiEvents(
    chunk({
      tool_calls: [
        {
          index: 0,
          id: "call_1",
          type: "function",
          function: { name: "read_file", arguments: '{"path"' },
        },
      ],
    }) +
      chunk({ tool_calls: [{ index: 0, function: { arguments: ':"a"}' } }] }) +
      chunk({}, "tool_calls")
  );
  const call = events.at(-1)?.candidates?.[0]?.content?.parts?.[0]?.functionCall;
  check(
    "unchanged: a streamed tool call arrives whole at the finish",
    call?.name === "read_file" && call?.args?.path === "a" && finishes(events)[0] === "STOP",
    JSON.stringify(events)
  );
}

process.stdout.write(failed ? `${failed} failed\n` : "all passed\n");
process.exit(failed ? 1 : 0);
