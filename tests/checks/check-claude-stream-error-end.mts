// After an error event in a Claude stream nothing else is sent: not a second error, not a
// message_stop, also when no content came before it (the pipe guard, createDisconnectAwareStream,
// must not add "Provider returned empty content" after it). A stream the upstream cuts off
// without message_stop stays an error, never a normal finish: it ends with the error event and
// the failure reaches onError (so the call log and the fallback see it). Fake data only; no
// network. Run from the repository root:
//   sh tests/checks/run.sh check-claude-stream-error-end.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { createDisconnectAwareStream, createStreamController } =
  await import("../../open-sse/utils/streamHandler.ts");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const enc = new TextEncoder();
const ev = (type: string, data: unknown) =>
  enc.encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
async function run(chunks: Uint8Array[]) {
  const source = new ReadableStream<Uint8Array>({
    start(c) {
      for (const x of chunks) c.enqueue(x);
      c.close();
    },
  });
  const errors: unknown[] = [];
  const ctl = createStreamController({
    clientResponseFormat: "claude",
    onError: (e) => {
      errors.push(e.message);
    },
  });
  const out = createDisconnectAwareStream(
    { readable: source, writable: new WritableStream() },
    ctl
  );
  const text = await new Response(out).text();
  return {
    events: text
      .split("\n")
      .filter((l) => l.startsWith("event: "))
      .map((l) => l.slice(7)),
    text,
    errors,
  };
}
const START = ev("message_start", {
  type: "message_start",
  message: {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "m",
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 0 },
  },
});
const ERR = ev("error", {
  type: "error",
  error: { type: "overloaded_error", message: "Overloaded" },
});
{
  const r = await run([
    START,
    ev("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "" },
    }),
    ev("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: "hm" },
    }),
    ERR,
  ]);
  check(
    "an error after thinking: the error is the last event",
    r.events.at(-1) === "error" && r.events.filter((e) => e === "error").length === 1,
    r.events.join(",")
  );
}
{
  const r = await run([START, ERR]);
  check(
    "an error right after message_start (no content yet): the error is the last event, one error, no failure of its own reported",
    r.events.at(-1) === "error" &&
      r.events.filter((e) => e === "error").length === 1 &&
      r.errors.length === 0,
    r.events.join(",") + " | onError " + JSON.stringify(r.errors)
  );
}
{
  const r = await run([START, ev("ping", { type: "ping" }), ERR]);
  check(
    "message_start, ping, error: one error, last",
    r.events.at(-1) === "error" &&
      r.events.filter((e) => e === "error").length === 1 &&
      r.errors.length === 0,
    r.events.join(",") + " | onError " + JSON.stringify(r.errors)
  );
}
const TEXT_START = ev("content_block_start", {
  type: "content_block_start",
  index: 0,
  content_block: { type: "text", text: "" },
});
const TEXT_DELTA = ev("content_block_delta", {
  type: "content_block_delta",
  index: 0,
  delta: { type: "text_delta", text: "Hello" },
});
const MISSING = "Upstream stream ended without a terminal marker";
{
  const r = await run([START, TEXT_START, TEXT_DELTA]);
  check(
    "a stream cut after text ends with the error event, never a max_tokens finish",
    r.events.at(-1) === "error" &&
      r.events.filter((e) => e === "error").length === 1 &&
      !r.events.includes("message_stop") &&
      !r.events.includes("message_delta") &&
      !r.text.includes("max_tokens"),
    r.events.join(",")
  );
  check(
    "the cut stream's failure reaches onError with its reason",
    r.errors.length === 1 && r.errors[0] === MISSING,
    JSON.stringify(r.errors)
  );
  check("the text already sent stays in the answer", r.text.includes('"Hello"'));
}
{
  const r = await run([START]);
  check(
    "a stream cut right after message_start ends with one error and reports it",
    r.events.at(-1) === "error" &&
      r.events.filter((e) => e === "error").length === 1 &&
      r.errors.length === 1,
    r.events.join(",") + " | onError " + JSON.stringify(r.errors)
  );
}
{
  const r = await run([
    START,
    TEXT_START,
    TEXT_DELTA,
    ev("content_block_stop", { type: "content_block_stop", index: 0 }),
    ev("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 1 },
    }),
    ev("message_stop", { type: "message_stop" }),
  ]);
  check(
    "a complete stream stays a normal finish: no error event, nothing reported",
    r.events.at(-1) === "message_stop" && !r.events.includes("error") && r.errors.length === 0,
    r.events.join(",") + " | onError " + JSON.stringify(r.errors)
  );
}
if (failed) process.exitCode = 1;
