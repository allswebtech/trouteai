// A Claude passthrough stream that finishes cleanly (stop_reason end_turn / stop_sequence) with
// no content block stays a 200 empty answer: the real events flow through and no in-band error
// is injected. A stream that ends with no finish reason and no content still surfaces the
// empty-response error (never a silent empty 200). Fake data only; no network. Run from the root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-stream-claude-empty.mts
import { createPassthroughStreamWithLogger } from "../../open-sse/utils/stream.ts";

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

async function relay(chunks: Uint8Array[]) {
  const source = new ReadableStream<Uint8Array>({
    start(c) {
      for (const x of chunks) c.enqueue(x);
      c.close();
    },
  });
  let failure: { code?: string } | null = null;
  const stream = createPassthroughStreamWithLogger(
    "anthropic",
    null,
    null,
    "claude-sonnet-4-6",
    "conn-1",
    { messages: [{ role: "user", content: "hi" }] },
    null,
    null,
    (p) => {
      failure = p as { code?: string };
    },
    "claude"
  );
  const out = source.pipeThrough(stream as never);
  let text = "";
  try {
    text = await new Response(out).text();
  } catch {
    // an aborted stream still delivered the events before the abort
  }
  return { text, failure: failure as { code?: string } | null };
}

const delta = (stop_reason: string) =>
  ev("message_delta", { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 0 } });

// 1 & 2: a clean empty finish stays a 200 (no injected error).
for (const reason of ["end_turn", "stop_sequence"]) {
  const { text, failure } = await relay([ev("message_start", START), delta(reason), ev("message_stop", {})]);
  check(
    `clean empty ${reason}: no error injected`,
    !/event:\s*error/.test(text) && failure === null,
    text.replace(/\n+/g, " ").slice(-160)
  );
  check(
    `clean empty ${reason}: the real finish reaches the client`,
    text.includes(`"stop_reason":"${reason}"`),
    text.replace(/\n+/g, " ").slice(-120)
  );
}

// 3: a message lifecycle with no finish reason and no content still errors (regression guard).
{
  // The error path aborts the stream (controller.error), so the harness Response rejects and the
  // buffered bytes are not readable here; onFailure with empty_response is the reliable signal
  // that the in-band error fired instead of a silent empty 200.
  const { failure } = await relay([ev("message_start", START), ev("message_stop", {})]);
  check(
    "empty with no finish reason: in-band error surfaced",
    failure?.code === "empty_response",
    failure?.code ?? "no-failure"
  );
}

// 4: content plus a clean finish is an ordinary answer (sanity).
{
  const { text, failure } = await relay([
    ev("message_start", START),
    ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
    ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Hi" } }),
    ev("content_block_stop", { index: 0 }),
    delta("end_turn"),
    ev("message_stop", {}),
  ]);
  check(
    "content + end_turn: ordinary answer, no error",
    !/event:\s*error/.test(text) && failure === null && text.includes("Hi"),
    text.replace(/\n+/g, " ").slice(-140)
  );
}

if (failed > 0) {
  console.log(`FAIL  ${failed} Claude empty-stream check(s) failed`);
  process.exit(1);
}
console.log("PASS  check-stream-claude-empty");
