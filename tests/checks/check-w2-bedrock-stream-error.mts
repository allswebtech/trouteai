// Bedrock streaming: an exception inside the stream (throttling, validation, model error)
// ends the answer as an error. Before, the error chunk was followed by a normal
// finish_reason "stop", so a Claude client got end_turn on a cut-off answer.
// A normal stream still ends with its finish reason, usage and [DONE].
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-bedrock-stream-error.mts
const { BedrockExecutor } = await import("../../open-sse/executors/bedrock.ts");
const { openaiToClaudeResponse, flushTruncatedClaudeStream } =
  await import("../../open-sse/translator/response/openai-to-claude.ts");
const { initState } = await import("../../open-sse/translator/index.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

function fakeClient(events: Array<Record<string, unknown>>) {
  return () => ({
    async send() {
      return {
        stream: (async function* () {
          for (const event of events) yield event;
        })(),
      };
    },
  });
}

async function run(events: Array<Record<string, unknown>>) {
  const executor = new BedrockExecutor(fakeClient(events));
  const { response } = await executor.execute({
    model: "made-up.model-v1",
    body: { messages: [{ role: "user", content: "hi" }] },
    stream: true,
    credentials: { apiKey: "made-up-" + "bedrock-value" },
    signal: null,
    log: null,
  });
  const text = await response.text();
  const chunks = text
    .split("\n\n")
    .map((frame) => frame.replace(/^data: /, "").trim())
    .filter((data) => data && data !== "[DONE]")
    .map((data) => JSON.parse(data));
  // What a Claude client gets from the same stream.
  const state = initState("claude") as Record<string, unknown>;
  const claudeEvents: Array<Record<string, unknown>> = [];
  for (const chunk of chunks) {
    for (const item of openaiToClaudeResponse(chunk, state) || []) claudeEvents.push(item);
  }
  for (const item of openaiToClaudeResponse(null, state) || []) claudeEvents.push(item);
  if (!state.upstreamError) {
    for (const item of flushTruncatedClaudeStream(state) || []) claudeEvents.push(item);
  }
  const stopReasons = claudeEvents
    .filter((e) => e.type === "message_delta")
    .map((e) => (e.delta as Record<string, unknown>)?.stop_reason);
  return { text, chunks, stopReasons, upstreamError: state.upstreamError };
}

const partial = { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "Half of an ans" } } };

for (const [label, exception] of [
  ["throttling", { throttlingException: { name: "ThrottlingException", message: "Too many" } }],
  [
    "model stream error",
    { modelStreamErrorException: { name: "ModelStreamErrorException", message: "broke" } },
  ],
] as const) {
  const { text, chunks, stopReasons, upstreamError } = await run([partial, exception]);
  const errorIndex = chunks.findIndex((c) => c.error);
  const stopAfterError = chunks
    .slice(errorIndex + 1)
    .some((c) => c.choices?.[0]?.finish_reason === "stop");
  check(`${label}: the error chunk is sent`, errorIndex >= 0);
  check(`${label}: no finish_reason stop after the error`, errorIndex >= 0 && !stopAfterError);
  check(`${label}: the stream still ends with [DONE]`, text.trimEnd().endsWith("data: [DONE]"));
  check(
    `${label}: a Claude client gets an error, not end_turn`,
    !stopReasons.includes("end_turn") && !!upstreamError,
    `stop reasons: ${JSON.stringify(stopReasons)}`
  );
}

{
  const { text, chunks, stopReasons } = await run([
    { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "A whole answer." } } },
    { messageStop: { stopReason: "end_turn" } },
    { metadata: { usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 } } },
  ]);
  const last = chunks[chunks.length - 1];
  check("normal stream: content streamed", text.includes("A whole answer."));
  check(
    "normal stream: ends with finish_reason stop",
    last?.choices?.[0]?.finish_reason === "stop"
  );
  check("normal stream: usage on the last chunk", last?.usage?.total_tokens === 7);
  check("normal stream: ends with [DONE]", text.trimEnd().endsWith("data: [DONE]"));
  check("normal stream: a Claude client gets end_turn", stopReasons.includes("end_turn"));
}

console.log(
  failed === 0 ? "bedrock stream error: all passed" : `bedrock stream error: ${failed} failed`
);
process.exit(failed === 0 ? 0 : 1);
