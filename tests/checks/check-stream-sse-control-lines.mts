// Passthrough streams do not forward an upstream's SSE control lines that the client's protocol
// does not have: `id:`, `retry:` and `:` comment lines go to no client, and `event:` lines go
// only to Responses API and Claude Messages clients (a Chat Completions stream has no `event:`
// field). The event name is still used inside the stream, so a typed event keeps working.
// Fake data only; no network.
//   sh tests/checks/run.sh check-stream-sse-control-lines.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { createPassthroughStreamWithLogger } = await import("../../open-sse/utils/stream.ts");
const { createSSEEventPrefixBuffer } = await import("../../open-sse/utils/streamHelpers.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

async function passthrough(sse: string, clientFormat: string): Promise<string> {
  const upstream = new Response(sse).body as ReadableStream<Uint8Array>;
  const out = upstream.pipeThrough(
    createPassthroughStreamWithLogger(
      "openai-compatible-fake",
      null,
      null,
      "fake-model",
      null,
      { messages: [{ role: "user", content: "hi" }] },
      null,
      null,
      null,
      clientFormat
    ) as never
  );
  let text = "";
  try {
    text = await new Response(out).text();
  } catch {
    // the events before a stream error are still in the text read so far
  }
  return text;
}

// The upstream's own control lines (TRouteAI's `: x-trouteai-...` comment is ours and stays).
const UPSTREAM_CONTROL = /^(?:id:|retry:|: (?!x-trouteai-)).*$/m;
const controlLine = UPSTREAM_CONTROL;
const firstControl = (out: string) => out.match(UPSTREAM_CONTROL)?.[0] ?? "";
const eventLine = /^event:/m;

// ---- Chat Completions client: no control lines, no event lines ---------------------------------
{
  const chunk = (delta: unknown, finish: string | null = null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-fake12345",
      object: "chat.completion.chunk",
      created: 1,
      model: "fake-model",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  const sse =
    ": keep-alive comment\n\n" +
    "id: 1\nretry: 3000\nevent: message\n" +
    chunk({ role: "assistant", content: "Hello" }) +
    "id: 2\n" +
    chunk({ content: " world" }) +
    chunk({}, "stop") +
    "data: [DONE]\n\n";
  const out = await passthrough(sse, "openai");
  check(
    "chat: no id:/retry:/comment line reaches the client",
    !controlLine.test(out),
    firstControl(out)
  );
  check("chat: no event: line reaches the client", !eventLine.test(out), out.slice(0, 160));
  check(
    "chat: the answer text still arrives",
    /"content":"Hello"/.test(out) && /" world"/.test(out)
  );
  check("chat: the stream still ends with [DONE]", /data: \[DONE\]/.test(out));
}

// ---- Responses client: event lines kept, control lines dropped ----------------------------------
{
  const ev = (type: string, data: Record<string, unknown>) =>
    `event: ${type}\nid: x\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const sse =
    ": comment\n\n" +
    ev("response.created", { response: { id: "resp_fake1", status: "in_progress", output: [] } }) +
    ev("response.output_text.delta", {
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      delta: "Hi",
    }) +
    ev("response.completed", {
      response: {
        id: "resp_fake1",
        status: "completed",
        output: [],
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    });
  const out = await passthrough(sse, "openai-responses");
  check(
    "responses: event: framing is kept",
    /^event: response\.output_text\.delta$/m.test(out),
    out.slice(0, 200)
  );
  check(
    "responses: no id:/comment line reaches the client",
    !controlLine.test(out),
    firstControl(out)
  );
  check("responses: the delta arrives", /"delta":"Hi"/.test(out));
}

// ---- Claude client: event lines kept, control lines dropped -------------------------------------
{
  const ev = (type: string, data: Record<string, unknown>) =>
    `event: ${type}\nretry: 1000\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const sse =
    ev("message_start", {
      message: {
        id: "msg_fake1",
        type: "message",
        role: "assistant",
        model: "fake-model",
        content: [],
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    }) +
    ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
    ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Hi" } }) +
    ": comment\n\n" +
    ev("content_block_stop", { index: 0 }) +
    ev("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }) +
    ev("message_stop", {});
  const out = await passthrough(sse, "claude");
  check(
    "claude: event: framing is kept",
    /^event: content_block_delta$/m.test(out),
    out.slice(0, 200)
  );
  check(
    "claude: no retry:/comment line reaches the client",
    !controlLine.test(out),
    firstControl(out)
  );
  check("claude: the text arrives", /"text":"Hi"/.test(out));
}

// ---- The buffer itself -------------------------------------------------------------------------
{
  const quiet = createSSEEventPrefixBuffer({ forwardEvent: false });
  quiet.remember("event: response.output_text.delta");
  quiet.remember("id: 7");
  check(
    "buffer: an event name not forwarded is still readable",
    quiet.eventType() === "response.output_text.delta"
  );
  check(
    "buffer: nothing is prefixed to the data line",
    quiet.prefixData("data: {}\n\n", "data: {}") === "data: {}\n\n"
  );
  quiet.clear();
  check("buffer: clear forgets the event name", quiet.eventType() === "");

  const loud = createSSEEventPrefixBuffer();
  loud.remember("event: ping");
  loud.remember(": comment");
  check(
    "buffer: by default the event line is forwarded, the comment is not",
    loud.prefixData("data: {}\n\n", "data: {}") === "event: ping\ndata: {}\n\n"
  );
}

process.stdout.write(failed === 0 ? "PASS  all\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
