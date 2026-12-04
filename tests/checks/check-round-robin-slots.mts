// No slot of a round-robin combo is ever lost. Thirty sessions run through one combo for days: a
// slot that one rare ending does not give back keeps the account "full" for ever. Each case below
// ends a request one way; after each: no slot in use, nobody in the fair queue, no pause that
// outlives its time, no timer left running. In-process, stand-in accounts.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-round-robin-slots.mts
import { handleComboChat } from "../../open-sse/services/combo.ts";
import * as semaphore from "../../open-sse/services/rateLimitSemaphore.ts";
import * as sticky from "../../open-sse/services/combo/sessionStickiness.ts";
import { waitingCount } from "../../open-sse/services/combo/fairQueue.ts";
import { clearAllModelLockouts, lockModel } from "../../open-sse/services/accountFallback.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const quiet = { info() {}, warn() {}, debug() {}, error() {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
sticky.__setStickinessHeadroomFetcherForTests(async () => undefined);
sticky.__setStickinessConnectionFetcherForTests(async () => ({}));
sticky.__setStickinessQuotaCheckerForTests(() => false);

const MODEL = "kiro/claude-opus-5.5";
const RAW = "claude-opus-5.5";
type Msg = { role: string; content: string };
type Mode =
  | "ok"
  | "stream"
  | "stream-error"
  | "stream-long"
  | "error"
  | "refuse-once"
  | "cut"
  | "hang"
  | "client-wait";

// What the stand-in does for each tag; the client's own signal for "client-wait".
const modes = new Map<string, Mode>();
let clientSignal: AbortSignal | null = null;
let holdMs = 50;
const json = (status: number, body: unknown, account: string, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "x-trouteai-selected-connection-id": account, ...extra },
  });
const okBody = { id: "msg_x", type: "message", role: "assistant", model: MODEL, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } };
const sse = (frames: string[], opts: { failAfter?: number; endless?: boolean } = {}) => {
  const enc = new TextEncoder();
  let i = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      timer = setInterval(() => {
        if (opts.failAfter !== undefined && i === opts.failAfter) {
          clearInterval(timer!);
          controller.error(new Error("upstream connection reset"));
          return;
        }
        if (!opts.endless && i >= frames.length) {
          clearInterval(timer!);
          controller.close();
          return;
        }
        controller.enqueue(enc.encode(frames[i % frames.length]));
        i++;
      }, 10);
    },
    cancel() {
      if (timer) clearInterval(timer);
      upstreamCancelled++;
    },
  });
};
let upstreamCancelled = 0;
const FRAMES = [
  `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { ...okBody, content: [], stop_reason: null } })}\n\n`,
  `event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n`,
  `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n`,
  `event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n`,
  `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n`,
  `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
];
const refusedOnce = new Set<string>();
async function handleSingleModel(body: Record<string, unknown>, _m: string, target: { connectionId?: string; modelAbortSignal?: AbortSignal }) {
  const account = String(target?.connectionId);
  const messages = body.messages as Msg[];
  const tag = messages[messages.length - 1].content;
  const mode = modes.get(tag) ?? "ok";
  if (mode === "cut") throw new TypeError("fetch failed: other side closed");
  if (mode === "error") return json(500, { error: { message: "upstream error" } }, account);
  if (mode === "refuse-once" && !refusedOnce.has(tag)) {
    refusedOnce.add(tag);
    lockModel("kiro", account, RAW, "rate_limit", 300);
    return json(429, { error: { message: "Too many requests", type: "rate_limit_error" } }, account, { "retry-after": "1" });
  }
  if (mode === "hang") {
    await new Promise<void>((resolve) => target?.modelAbortSignal?.addEventListener("abort", () => resolve(), { once: true }));
    return json(499, { error: { message: "aborted" } }, account);
  }
  if (mode === "client-wait") {
    const sig = clientSignal;
    await new Promise<void>((resolve) => {
      if (!sig || sig.aborted) return resolve();
      sig.addEventListener("abort", () => resolve(), { once: true });
    });
    return json(499, { error: { message: "Client disconnected" } }, account);
  }
  await sleep(holdMs);
  if (mode === "stream" || mode === "stream-error" || mode === "stream-long") {
    const stream =
      mode === "stream"
        ? sse(FRAMES)
        : mode === "stream-error"
          ? sse(FRAMES, { failAfter: 3 })
          : sse(FRAMES.slice(2, 3), { endless: true });
    return new Response(mode === "stream-long" ? concatStart(stream) : stream, {
      status: 200,
      headers: { "content-type": "text/event-stream", "x-trouteai-selected-connection-id": account },
    });
  }
  return json(200, okBody, account);
}
// An endless answer that starts like a real one.
function concatStart(rest: ReadableStream<Uint8Array>) {
  const enc = new TextEncoder();
  const reader = rest.getReader();
  let started = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!started) {
        started = true;
        controller.enqueue(enc.encode(FRAMES[0] + FRAMES[1]));
        return;
      }
      const { value, done } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel() {
      return reader.cancel();
    },
  });
}

let available = (_m: string, _t: unknown): boolean | Promise<boolean> => true;
function send(comboName: string, messages: Msg[], config: Record<string, unknown> = {}, signal: AbortSignal | null = null, stream = false) {
  return handleComboChat({
    body: { model: comboName, messages, stream },
    combo: {
      name: comboName,
      strategy: "round-robin",
      models: ["alpha", "bravo"].map((id, i) => ({ id: `${comboName}-${i}`, kind: "model", model: MODEL, providerId: "kiro", connectionId: id })),
      config,
    },
    handleSingleModel: handleSingleModel as never,
    isModelAvailable: ((m: string, t: unknown) => available(m, t)) as never,
    log: quiet,
    settings: {},
    allCombos: [],
    signal,
  } as never) as Promise<Response>;
}
const user = (tag: string): Msg[] => [{ role: "user", content: tag }];
const turn2 = (first: string, tag: string): Msg[] => [{ role: "user", content: first }, { role: "assistant", content: "ok" }, { role: "user", content: tag }];
const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
async function settle(): Promise<{ running: number; queued: number; staleePauses: number; timers: number }> {
  // let every pause end (at most 5 s) and every short timer fire
  const pauses = Object.values(semaphore.getStats()).map((s) => (s.rateLimitedUntil ? Date.parse(s.rateLimitedUntil) - Date.now() : 0));
  await sleep(Math.min(5200, Math.max(0, ...pauses) + 200));
  const stats = Object.values(semaphore.getStats());
  return {
    running: stats.reduce((n, s) => n + (s.running || 0), 0),
    queued: stats.reduce((n, s) => n + (s.queued || 0), 0),
    staleePauses: stats.filter((s) => s.rateLimitedUntil && Date.parse(s.rateLimitedUntil) < Date.now()).length,
    timers: timers(),
  };
}
let baseTimers = 0;
async function after(name: string, combos: string[]) {
  const s = await settle();
  const queue = combos.reduce((n, c) => n + waitingCount(c), 0);
  check(
    `${name}: no slot in use, nobody waiting, no stale pause, no timer left`,
    s.running === 0 && s.queued === 0 && queue === 0 && s.staleePauses === 0 && s.timers <= baseTimers,
    `slots ${s.running}, gate queue ${s.queued}, fair queue ${queue}, stale pauses ${s.staleePauses}, timers ${s.timers}/${baseTimers}`
  );
}
async function drain(r: Response) {
  try {
    await r.text();
  } catch {
    // an answer that breaks off
  }
}

// warm-up: modules load their own long-lived timers once
await drain(await send("warm", user("warm")));
await sleep(300);
baseTimers = timers();

// 1. Answers that end well.
await drain(await send("s1", user("ok-1")));
modes.set("stream-1", "stream");
await drain(await send("s1", user("stream-1"), {}, null, true));
await after("an answer that ends well, plain and streamed", ["s1"]);

// 2. An upstream error before the first frame (both accounts).
modes.set("err-1", "error");
const e1 = await send("s2", user("err-1"));
await drain(e1);
await after(`an upstream error before the first frame (${e1.status})`, ["s2"]);

// 3. An error after the first frame.
modes.set("serr-1", "stream-error");
await drain(await send("s3", user("serr-1"), {}, null, true));
await after("an error after the first frame", ["s3"]);

// 4. A refusal that is asked once more (the pinned turn waits out its account's reset).
await drain(await send("s4", user("p4")));
modes.set("p4-2", "refuse-once");
const r4 = await send("s4", turn2("p4", "p4-2"));
await drain(r4);
await after(`a refusal asked once more (${r4.status})`, ["s4"]);

// 5. The upstream's connection cut (the call throws).
modes.set("cut-1", "cut");
const r5 = await send("s5", user("cut-1"));
await drain(r5);
await after(`the upstream's connection cut (${r5.status})`, ["s5"]);

// 6. The per-target timer fires.
modes.set("hang-1", "hang");
const r6 = await send("s6", user("hang-1"), { targetTimeoutMs: 300 });
await drain(r6);
await after(`the per-target timer firing (${r6.status})`, ["s6"]);

// 7. The client leaves while it waits in the fair queue.
{
  holdMs = 1500;
  const cfg = { concurrencyPerModel: 1, queueTimeoutMs: 5000 };
  const held = [send("s7", user("h7a"), cfg), send("s7", user("h7b"), cfg)];
  await sleep(50);
  const ac = new AbortController();
  const p = send("s7", user("w7"), cfg, ac.signal);
  await sleep(100);
  const queued = waitingCount("s7");
  ac.abort();
  const r = await p;
  await Promise.all(held.map(async (h) => drain(await h)));
  holdMs = 50;
  check("the client that left the fair queue got 499 at once", queued === 1 && r.status === 499, `queued ${queued}, ${r.status}`);
  await after("the client leaving while it waits in the queue", ["s7"]);
}

// 8. The client leaves while its turn waits for its own full account.
{
  holdMs = 1500;
  const cfg = { concurrencyPerModel: 1, queueTimeoutMs: 5000 };
  await drain(await send("s8", user("c8")));
  const filler = send("s8", turn2("c8", "c8-fill"), cfg);
  await sleep(50);
  const ac = new AbortController();
  const p = send("s8", turn2("c8", "c8-2"), cfg, ac.signal);
  await sleep(150);
  ac.abort();
  const r = await p;
  await drain(await filler);
  holdMs = 50;
  check("the client that left while waiting for its own account got 499", r.status === 499, `${r.status}`);
  await after("the client leaving while it waits for its own account", ["s8"]);
}

// 9. The client leaves while every account cools down (the request waits for the first one).
{
  lockModel("kiro", "alpha", RAW, "rate_limit", 1500);
  lockModel("kiro", "bravo", RAW, "rate_limit", 1500);
  available = () => false;
  const ac = new AbortController();
  const p = send("s9", user("c9"), {}, ac.signal);
  await sleep(200);
  ac.abort();
  const r = await p;
  available = () => true;
  clearAllModelLockouts();
  check("the client that left while every account cooled got 499", r.status === 499, `${r.status}`);
  await after("the client leaving while every account cools down", ["s9"]);
}

// 10. The client leaves during the upstream call, before the first frame.
{
  const ac = new AbortController();
  clientSignal = ac.signal;
  modes.set("c10", "client-wait");
  const p = send("s10", user("c10"), {}, ac.signal);
  await sleep(100);
  ac.abort();
  const r = await p;
  await drain(r);
  clientSignal = null;
  check("the client that left during the upstream call got 499", r.status === 499, `${r.status}`);
  await after("the client leaving during the upstream call", ["s10"]);
}

// 11. The client leaves in the middle of a streamed answer.
{
  modes.set("c11", "stream-long");
  const r = await send("s11", user("c11"), {}, null, true);
  const reader = r.body!.getReader();
  await reader.read();
  await reader.read();
  let guard: ReturnType<typeof setTimeout> | undefined;
  const cancelled = await Promise.race([
    reader.cancel().then(() => true),
    new Promise<boolean>((r) => (guard = setTimeout(() => r(false), 2000))),
  ]);
  clearTimeout(guard);
  check(
    "a client that leaves a streamed answer is let go at once and the upstream answer is cancelled",
    cancelled && upstreamCancelled === 1,
    `cancel ${cancelled ? "returned" : "hung"}, upstream cancelled ${upstreamCancelled}`
  );
  await after("the client leaving in the middle of a streamed answer", ["s11"]);
}

// 12. An exception inside the gateway's own code on the way (the availability check throws
// after the fair queue handed the request a slot).
{
  holdMs = 400;
  const cfg = { concurrencyPerModel: 1, queueTimeoutMs: 3000 };
  const held = [send("s12", user("h12a"), cfg), send("s12", user("h12b"), cfg)];
  await sleep(50);
  let calls = 0;
  available = () => {
    calls++;
    if (calls > 2) throw new Error("a check inside the gateway broke");
    return true;
  };
  let thrown = "";
  try {
    await drain(await send("s12", user("t12"), cfg));
  } catch (err) {
    thrown = String((err as Error).message);
  }
  available = () => true;
  await Promise.all(held.map(async (h) => drain(await h)));
  holdMs = 50;
  check("the exception reached the caller (the gateway answers it as an error)", thrown.length > 0, thrown);
  await after("an exception inside the gateway's own code", ["s12"]);
}

// 13. The wait deadline is reached (busy).
{
  holdMs = 1500;
  const cfg = { concurrencyPerModel: 1, queueTimeoutMs: 1000 };
  const held = [send("s13", user("h13a"), cfg), send("s13", user("h13b"), cfg)];
  await sleep(50);
  const r = await send("s13", user("w13"), cfg);
  await drain(r);
  await Promise.all(held.map(async (h) => drain(await h)));
  holdMs = 50;
  check("past the deadline the answer is busy (429)", r.status === 429, `${r.status}`);
  await after("the wait deadline reached", ["s13"]);
}

sticky.clearAllStickyBindings();
console.log(failed ? `${failed} failed` : "all passed");
process.exit(0);
