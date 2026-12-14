// chatCore's stream controller listens for an abort on the client's request signal
// (open-sse/utils/streamHandler.ts). When the request ends without a stream to the client (a
// non-streamed answer, an upstream error), that listener is removed. A combo target's signal is
// an AbortSignal.any() composite, and Node keeps such a signal, with everything its listeners
// reach (the request, its body, the provider's wire body), while an abort listener is on it: a
// gateway that answered many non-streamed combo calls grew without end. A streamed answer keeps
// the listener while it streams, and a client that leaves still aborts the upstream call.
// Through handleChatCore itself, with fetch answering in place of Kiro. Fake data only; no
// network. Run from the repository root:
//   sh tests/checks/run.sh check-chatcore-client-signal-release.mts
import { getEventListeners } from "node:events";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const { crc32 } = await import("../../open-sse/executors/kiro/eventstream.ts");
const { initTranslators } = await import("../../open-sse/translator/index.ts");
await initTranslators();
setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const enc = new TextEncoder();
function frame(type: string, payload: unknown): Uint8Array {
  const headerBytes: number[] = [];
  for (const [name, value] of [
    [":message-type", "event"],
    [":content-type", "application/json"],
    [":event-type", type],
  ]) {
    const n = enc.encode(name);
    const v = enc.encode(value);
    headerBytes.push(n.length, ...n, 7, v.length >> 8, v.length & 0xff, ...v);
  }
  const body = enc.encode(JSON.stringify(payload));
  const total = 12 + headerBytes.length + body.length + 4;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, total);
  view.setUint32(4, headerBytes.length);
  view.setUint32(8, crc32(out.slice(0, 8)));
  out.set(headerBytes, 12);
  out.set(body, 12 + headerBytes.length);
  view.setUint32(total - 4, crc32(out.slice(0, total - 4)));
  return out;
}
const answerFrames = () => [
  frame("assistantResponseEvent", { content: "ok, booked" }),
  frame("metadataEvent", { stopReason: "END_TURN" }),
  frame("contextUsageEvent", { contextUsagePercentage: 4 }),
  frame("meteringEvent", { unit: "credit", usage: 0.01 }),
];

type Upstream = (signal: AbortSignal | undefined) => Promise<Response>;
const answer: Upstream = async () =>
  new Response(
    new ReadableStream({
      start(c) {
        for (const f of answerFrames()) c.enqueue(f);
        c.close();
      },
    }),
    { status: 200, headers: { "content-type": "application/vnd.amazon.eventstream" } }
  );
const quiet = { info() {}, warn() {}, debug() {}, error() {} };
const abortListeners = (signal: AbortSignal) => getEventListeners(signal, "abort").length;

/** One /v1/messages call with `signal` as the client's request signal. */
async function send(signal: AbortSignal, stream: boolean, upstream: Upstream) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((_url: unknown, init: { signal?: AbortSignal } = {}) =>
    upstream(init.signal)) as never;
  const body = {
    model: "claude-sonnet-5",
    max_tokens: 1000,
    stream,
    messages: [{ role: "user", content: "book a haircut on the 20th" }],
  };
  try {
    const result: any = await handleChatCore({
      body: structuredClone(body),
      modelInfo: { provider: "kiro", model: "claude-sonnet-5" },
      credentials: {
        accessToken: "fake-access-token",
        providerSpecificData: {
          profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST",
        },
      },
      clientRawRequest: { endpoint: "/v1/messages", body, headers: {}, signal },
      log: quiet,
    } as never);
    return result?.response as Response | undefined;
  } finally {
    globalThis.fetch = realFetch;
  }
}

const client = new AbortController();
const other = new AbortController();
// What a combo target hands chatCore: the client's signal merged with the target's own.
const composite = () => AbortSignal.any([client.signal, other.signal]);

// 1. A non-streamed answer: no listener left on the client's signal.
{
  const signal = composite();
  const response = await send(signal, false, answer);
  const text = response ? await response.text() : "";
  check(
    "1. a non-streamed answer is answered",
    response?.status === 200 && /booked/.test(text),
    `${response?.status} ${text.slice(0, 80)}`
  );
  check(
    "1. no abort listener is left on the client's signal",
    abortListeners(signal) === 0,
    `${abortListeners(signal)} left`
  );
}

// 2. An upstream error on a non-streamed call: no listener left either.
{
  const signal = composite();
  const response = await send(
    signal,
    false,
    async () =>
      new Response(JSON.stringify({ message: "Internal error", reason: null }), {
        status: 500,
        headers: { "content-type": "application/json" },
      })
  );
  if (response) await response.text();
  check("2. an upstream error is passed on", (response?.status ?? 0) >= 500, `${response?.status}`);
  check(
    "2. no abort listener is left on the client's signal",
    abortListeners(signal) === 0,
    `${abortListeners(signal)} left`
  );
}

// 3. A streamed answer keeps the listener while it streams; none is left once it has ended.
{
  const signal = composite();
  const response = await send(signal, true, answer);
  const during = abortListeners(signal);
  const text = response ? await response.text() : "";
  await new Promise((r) => setTimeout(r, 50));
  check(
    "3. a streamed answer streams",
    response?.status === 200 && /booked/.test(text),
    `${response?.status} ${text.length} chars`
  );
  check("3. the listener is there while the answer streams", during >= 1, `${during}`);
  check(
    "3. no abort listener is left after the stream ended",
    abortListeners(signal) === 0,
    `${abortListeners(signal)} left`
  );
}

// 4. A client that leaves during a non-streamed call still aborts the upstream call.
{
  const leaving = new AbortController();
  const signal = AbortSignal.any([leaving.signal, other.signal]);
  let upstreamAborted = false;
  const pending = send(signal, false, (upstreamSignal) => {
    setTimeout(() => leaving.abort("client_closed"), 30);
    return new Promise((_resolve, reject) => {
      upstreamSignal?.addEventListener("abort", () => {
        upstreamAborted = true;
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      });
    });
  });
  const response = await pending;
  if (response) await response.text().catch(() => "");
  check(
    "4. the client leaving aborts the upstream call",
    upstreamAborted,
    `status ${response?.status}`
  );
}

// 5. The memory itself: after a non-streamed answer the client's composite signal is collected.
{
  let ref: WeakRef<AbortSignal> | null = null;
  await (async () => {
    const signal = composite();
    ref = new WeakRef(signal);
    const response = await send(signal, false, answer);
    if (response) await response.text();
  })();
  for (let i = 0; i < 6 && ref!.deref(); i++) {
    await new Promise((r) => setTimeout(r, 20));
    gc();
  }
  check(
    "5. the composite signal of a finished non-streamed call is collected",
    ref!.deref() === undefined
  );
}

process.exit(failed > 0 ? 1 : 0);
