// After an error event in a Claude stream nothing else is sent: not a second error, not a
// message_stop, also when no content came before it (the pipe guard, createDisconnectAwareStream,
// must not add "Provider returned empty content" after it). Fake data only; no network. Run from
// the repository root:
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
if (failed) process.exitCode = 1;
