// A Claude stream that carries no content block is a failed answer, whatever stop reason it ends
// with: the client gets the in-band error and never a normal finish before it. These checks run
// the whole client path (the passthrough transform plus pipeWithDisconnect, the outer wrapper the
// client reads from), assert the exact order of the events the client sees, and that exactly one
// failure is recorded. A clean empty finish (end_turn / stop_sequence) is not let through: the
// outer content check would still report "Provider returned empty content" after message_stop,
// so the client would see a finish followed by an error. Fake data only; no network. Run from
// the root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-stream-claude-empty.mts
import { createPassthroughStreamWithLogger } from "../../open-sse/utils/stream.ts";
import { createStreamController, pipeWithDisconnect } from "../../open-sse/utils/streamHandler.ts";

for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const enc = new TextEncoder();
const ev = (type: string, data: Record<string, unknown>) =>
  enc.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);

const START = {
  message: {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-4-6",
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 3, output_tokens: 0 },
  },
};

const delta = (stop_reason: string) =>
  ev("message_delta", { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 0 } });

// The event names the client reads, in order (`event:` lines of the SSE body).
const eventOrder = (text: string) =>
  [...text.matchAll(/^event:\s*(\S+)/gm)].map((m) => m[1]).join(" > ");

async function relayToClient(chunks: Uint8Array[]) {
  const providerResponse = new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const x of chunks) c.enqueue(x);
        c.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } }
  );
  const innerFailures: string[] = [];
  const outerErrors: number[] = [];
  const streamController = createStreamController({
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    clientResponseFormat: "claude",
    onError: (error: unknown) => {
      outerErrors.push(Number((error as { statusCode?: number })?.statusCode) || 0);
    },
  } as never);
  const transform = createPassthroughStreamWithLogger(
    "anthropic",
    null,
    null,
    "claude-sonnet-4-6",
    "conn-1",
    { messages: [{ role: "user", content: "hi" }] },
    null,
    null,
    (p) => {
      innerFailures.push(String((p as { code?: string })?.code));
    },
    "claude"
  );
  const out = pipeWithDisconnect(providerResponse, transform as never, streamController as never, {
    stallTimeoutMs: 0,
  }) as ReadableStream<Uint8Array>;
  let text = "";
  const reader = out.getReader();
  const dec = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += dec.decode(value, { stream: true });
    }
  } catch {
    // the client stream may end in an error after the in-band event; the text read so far counts
  }
  return { text, order: eventOrder(text), innerFailures, outerErrors };
}

// 1-3: no content block, whatever the stop reason (or none): the client sees message_start and
// then the error, never a message_delta / message_stop before it; exactly one failure recorded.
for (const [name, chunks] of [
  ["end_turn", [ev("message_start", START), delta("end_turn"), ev("message_stop", {})]],
  ["stop_sequence", [ev("message_start", START), delta("stop_sequence"), ev("message_stop", {})]],
  ["no finish reason", [ev("message_start", START), ev("message_stop", {})]],
] as const) {
  const r = await relayToClient(chunks as unknown as Uint8Array[]);
  check(
    `empty Claude stream (${name}): client sees message_start > error`,
    r.order === "message_start > error",
    r.order
  );
  check(
    `empty Claude stream (${name}): no normal finish reaches the client`,
    !/"stop_reason":"(end_turn|stop_sequence)"/.test(r.text) &&
      !/event:\s*message_stop/.test(r.text),
    r.text.replace(/\n+/g, " ").slice(-160)
  );
  check(
    `empty Claude stream (${name}): one failure recorded (empty_response), not two`,
    r.innerFailures.length + r.outerErrors.length === 1 && r.innerFailures[0] === "empty_response",
    `inner=${r.innerFailures.join(",") || "-"} outer=${r.outerErrors.join(",") || "-"}`
  );
}

// 4: content plus a clean finish is an ordinary answer: every event in order, no error, nothing
// recorded as a failure.
{
  const r = await relayToClient([
    ev("message_start", START),
    ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
    ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Hi" } }),
    ev("content_block_stop", { index: 0 }),
    delta("end_turn"),
    ev("message_stop", {}),
  ]);
  check(
    "content + end_turn: ordinary answer in order, no error",
    r.order ===
      "message_start > content_block_start > content_block_delta > content_block_stop > message_delta > message_stop" &&
      r.text.includes("Hi"),
    r.order
  );
  check(
    "content + end_turn: no failure recorded",
    r.innerFailures.length === 0 && r.outerErrors.length === 0,
    `inner=${r.innerFailures.join(",") || "-"} outer=${r.outerErrors.join(",") || "-"}`
  );
}

if (failed > 0) {
  console.log(`FAIL  ${failed} Claude empty-stream check(s) failed`);
  process.exit(1);
}
console.log("PASS  check-stream-claude-empty");
