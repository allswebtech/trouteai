// ChatGPT Web streaming: an error event inside ChatGPT's stream ends the answer as an error.
// Before, the error text was followed by a normal finish_reason "stop", so a Claude client got
// end_turn on a failed answer. The error text stays visible, an error chunk follows, then [DONE].
// A normal answer still ends with finish_reason "stop" and [DONE].
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-cgpt-stream-error.mts
const { ChatGptWebExecutor, __resetChatGptWebCachesForTesting } =
  await import("../../open-sse/executors/chatgpt-web.ts");
const { __setTlsFetchOverrideForTesting } =
  await import("../../open-sse/services/chatgptTlsClient.ts");
const { openaiToClaudeResponse, flushTruncatedClaudeStream } =
  await import("../../open-sse/translator/response/openai-to-claude.ts");
const { initState } = await import("../../open-sse/translator/index.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

let breakBodyAfterEvents = false;

function sseBody(events: unknown[]): ReadableStream<Uint8Array> {
  const frames = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
  if (breakBodyAfterEvents) {
    // The connection breaks after the first events: the next read fails.
    let reads = 0;
    return new ReadableStream({
      pull(controller) {
        reads++;
        if (reads === 1) controller.enqueue(new TextEncoder().encode(frames));
        else controller.error(new Error("made-up connection reset"));
      },
    });
  }
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(frames + "data: [DONE]\n\n"));
      controller.close();
    },
  });
}

function install(conversationEvents: unknown[]) {
  __resetChatGptWebCachesForTesting();
  __setTlsFetchOverrideForTesting(async (url: string) => {
    const reply = (text: string, body: ReadableStream<Uint8Array> | null = null) => ({
      status: 200,
      headers: new Headers(),
      text,
      body,
    });
    if (url.endsWith("/api/auth/session")) {
      return reply(
        JSON.stringify({
          accessToken: "made-up-" + "access-value",
          expires: new Date(Date.now() + 3_600_000).toISOString(),
          user: { id: "user-example" },
        })
      );
    }
    if (url.endsWith("/backend-api/f/conversation")) return reply("", sseBody(conversationEvents));
    if (url === "https://chatgpt.com/") return reply("<html></html>");
    return reply("{}");
  });
}

const assistant = (id: string, text: string, status: string) => ({
  message: {
    id,
    author: { role: "assistant" },
    content: { content_type: "text", parts: [text] },
    status,
  },
  conversation_id: "conv-example",
});

async function run(conversationEvents: unknown[]) {
  install(conversationEvents);
  const executor = new ChatGptWebExecutor();
  const { response } = await executor.execute({
    model: "gpt-5.5",
    body: { messages: [{ role: "user", content: "hello" }] },
    stream: true,
    credentials: { apiKey: "made-up-" + "session-cookie" },
    signal: new AbortController().signal,
    log: null,
    clientHeaders: {},
  } as never);
  const text = await response.text();
  const chunks = text
    .split("\n\n")
    .map((frame) => frame.replace(/^data: /, "").trim())
    .filter((data) => data && data !== "[DONE]")
    .map((data) => JSON.parse(data));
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
  const content = chunks.map((c) => c.choices?.[0]?.delta?.content ?? "").join("");
  return { text, content, chunks, stopReasons, upstreamError: state.upstreamError };
}

{
  const { text, chunks, stopReasons, upstreamError } = await run([
    assistant("m1", "Half of an ans", "in_progress"),
    { error: "Something went wrong upstream" },
  ]);
  const finishes = chunks.map((c) => c.choices?.[0]?.finish_reason).filter(Boolean);
  check("error event: the partial answer streamed", text.includes("Half of an ans"));
  check(
    "error event: the error text stays visible",
    text.includes("[Error: Something went wrong upstream]")
  );
  check("error event: no finish_reason stop", !finishes.includes("stop"), JSON.stringify(finishes));
  check(
    "error event: an error chunk is sent",
    chunks.some((c) => c.error?.message === "Something went wrong upstream")
  );
  check("error event: the stream ends with [DONE]", text.trimEnd().endsWith("data: [DONE]"));
  check(
    "error event: a Claude client gets an error, not end_turn",
    !stopReasons.includes("end_turn") && !!upstreamError,
    `stop reasons: ${JSON.stringify(stopReasons)}`
  );
}

{
  breakBodyAfterEvents = true;
  const { text, chunks, stopReasons, upstreamError } = await run([
    assistant("m1", "Half of an ans", "in_progress"),
  ]);
  breakBodyAfterEvents = false;
  const finishes = chunks.map((c) => c.choices?.[0]?.finish_reason).filter(Boolean);
  check("broken read: the partial answer streamed", text.includes("Half of an ans"));
  check("broken read: the error text stays visible", text.includes("[Stream error: "));
  check("broken read: no finish_reason stop", !finishes.includes("stop"), JSON.stringify(finishes));
  check(
    "broken read: an error chunk is sent",
    chunks.some((c) => c.error?.message)
  );
  check("broken read: the stream ends with [DONE]", text.trimEnd().endsWith("data: [DONE]"));
  check(
    "broken read: a Claude client gets an error, not end_turn",
    !stopReasons.includes("end_turn") && !!upstreamError,
    `stop reasons: ${JSON.stringify(stopReasons)}`
  );
}

{
  const { text, content, chunks, stopReasons } = await run([
    assistant("m1", "A whole", "in_progress"),
    assistant("m1", "A whole answer.", "finished_successfully"),
  ]);
  const finishes = chunks.map((c) => c.choices?.[0]?.finish_reason).filter(Boolean);
  check("normal answer: content streamed", content === "A whole answer.", content);
  check("normal answer: ends with finish_reason stop", finishes.at(-1) === "stop");
  check("normal answer: no error chunk", !chunks.some((c) => c.error));
  check("normal answer: ends with [DONE]", text.trimEnd().endsWith("data: [DONE]"));
  check("normal answer: a Claude client gets end_turn", stopReasons.includes("end_turn"));
}

__setTlsFetchOverrideForTesting(null);
console.log(failed === 0 ? "cgpt stream error: all passed" : `cgpt stream error: ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
