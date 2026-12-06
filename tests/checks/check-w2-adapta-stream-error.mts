// Adapta Web streaming: an error event from Adapta, or a read that breaks, ends the answer as
// an error. Before, the error text was followed by a normal finish_reason "stop", so a Claude
// client got end_turn on a failed answer. The error text stays visible, an error chunk follows,
// then [DONE]. A normal answer still ends with finish_reason "stop" and [DONE].
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-adapta-stream-error.mts
const { AdaptaWebExecutor } = await import("../../open-sse/executors/adapta-web.ts");
const { openaiToClaudeResponse, flushTruncatedClaudeStream } =
  await import("../../open-sse/translator/response/openai-to-claude.ts");
const { initState } = await import("../../open-sse/translator/index.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const header = b64url({ alg: "RS256", typ: "JWT" });
const clientJwt = `${header}.${b64url({ sub: "alpha" })}.${"sig-" + "alpha"}`;
const sessionJwt = `${header}.${b64url({ sub: "alpha", exp: Math.floor(Date.now() / 1000) + 3600 })}.${"sig-" + "session"}`;

let streamEvents: unknown[] = [];
let breakAfterEvents = false;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.endsWith("/v1/client")) {
    return Response.json({ response: { sessions: [{ id: "sess_alpha", status: "active" }] } });
  }
  if (url.includes("/v1/client/sessions/")) return Response.json({ jwt: sessionJwt });
  if (url.endsWith("/api/chat/stream/v1")) {
    const text = streamEvents.map((e) => `data: ${JSON.stringify(e)}\n`).join("");
    let reads = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads++;
        if (reads === 1) {
          controller.enqueue(new TextEncoder().encode(text));
          return;
        }
        if (breakAfterEvents) controller.error(new Error("made-up connection reset"));
        else controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  }
  return new Response("not found", { status: 404 });
}) as typeof fetch;

async function run(events: unknown[], breakAfter = false) {
  streamEvents = events;
  breakAfterEvents = breakAfter;
  const executor = new AdaptaWebExecutor();
  const { response } = await executor.execute({
    model: "adapta-one",
    body: { messages: [{ role: "user", content: "hi" }] },
    stream: true,
    credentials: { apiKey: clientJwt },
    signal: new AbortController().signal,
    log: null,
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
  const finishes = chunks.map((c) => c.choices?.[0]?.finish_reason).filter(Boolean);
  return { text, chunks, content, finishes, stopReasons, upstreamError: state.upstreamError };
}

for (const [label, events, breakAfter] of [
  [
    "error event",
    [
      { type: "text-delta", id: "t1", delta: "Half of an ans" },
      { type: "error", errorText: "Model overloaded" },
    ],
    false,
  ],
  ["broken read", [{ type: "text-delta", id: "t1", delta: "Half of an ans" }], true],
] as const) {
  const r = await run(events as unknown[], breakAfter);
  check(`${label}: the partial answer streamed`, r.content.includes("Half of an ans"));
  check(
    `${label}: no finish_reason stop`,
    !r.finishes.includes("stop"),
    JSON.stringify(r.finishes)
  );
  check(
    `${label}: an error chunk is sent`,
    r.chunks.some((c) => c.error?.message)
  );
  check(`${label}: the stream ends with [DONE]`, r.text.trimEnd().endsWith("data: [DONE]"));
  check(
    `${label}: a Claude client gets an error, not end_turn`,
    !r.stopReasons.includes("end_turn") && !!r.upstreamError,
    `stop reasons: ${JSON.stringify(r.stopReasons)}`
  );
}

{
  const r = await run([
    { type: "text-delta", id: "quick-response", delta: "Loading" },
    { type: "text-delta", id: "t1", delta: "A whole " },
    { type: "text-delta", id: "t1", delta: "answer." },
    { type: "done" },
  ]);
  check("normal answer: content streamed", r.content === "A whole answer.", r.content);
  check("normal answer: ends with finish_reason stop", r.finishes.at(-1) === "stop");
  check("normal answer: no error chunk", !r.chunks.some((c) => c.error));
  check("normal answer: ends with [DONE]", r.text.trimEnd().endsWith("data: [DONE]"));
  check("normal answer: a Claude client gets end_turn", r.stopReasons.includes("end_turn"));
}
{
  const r = await run([{ type: "text-delta", id: "t1", delta: "Ends at the close." }]);
  check("answer that ends with the stream: finish_reason stop", r.finishes.at(-1) === "stop");
}

console.log(
  failed === 0 ? "adapta stream error: all passed" : `adapta stream error: ${failed} failed`
);
process.exit(failed === 0 ? 0 : 1);
