// A Kiro answer whose thinking takes long must reach the client as it comes. Before, the executor
// held thinking back until an answer part followed, so while Kiro was healthy and streaming
// thinking execute() had not returned: the client got pings only, and the handler's upstream
// start limit (executeWithUpstreamStartTimeout) and a combo's per-target limit
// (buildTargetTimeoutRunner) kept counting and cut a request that was alive. Now execute()
// returns at Kiro's first frame, so those limits measure what they say: the time to Kiro's first
// frame. Times here are scaled down: Kiro thinks for 3 s (a frame every 100 ms); the limits are
// 1.5 s. Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-kiro-thinking-stream.mts
const write = (line: string) => process.stdout.write(`${line}\n`);
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};

const { KiroExecutor } = await import("../../open-sse/executors/kiro.ts");
const { crc32 } = await import("../../open-sse/executors/kiro/eventstream.ts");
const { initTranslators, translateRequest } = await import("../../open-sse/translator/index.ts");
const { createSSEStream } = await import("../../open-sse/utils/stream.ts");
const { executeWithUpstreamStartTimeout } =
  await import("../../open-sse/handlers/chatCore/upstreamTimeouts.ts");
const { buildTargetTimeoutRunner } =
  await import("../../open-sse/services/combo/targetTimeoutRunner.ts");
const { ANTHROPIC_PING_FRAME, withEarlyStreamKeepalive } =
  await import("../../open-sse/utils/earlyStreamKeepalive.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(ok ? `PASS  ${name}` : `FAIL  ${name}${detail ? `  (${detail})` : ""}`);
};
setTimeout(() => {
  write("FAIL  the check finished within 50 s");
  process.exit(1);
}, 50_000).unref();
type Json = Record<string, any>;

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
const closing = () => [
  frame("metadataEvent", { stopReason: "END_TURN" }),
  frame("contextUsageEvent", { contextUsagePercentage: 1 }),
  frame("meteringEvent", { unit: "credit", usage: 0.1 }),
];
const refusal = () => [
  frame("metadataEvent", {
    stopReason: "CONTENT_FILTERED",
    stopDetails: { refusal: { category: "REASONING_EXTRACTION", explanation: "no" } },
  }),
  frame("contextUsageEvent", { contextUsagePercentage: 1 }),
];

type Piece = { bytes: Uint8Array; waitMs?: number };
// Kiro thinking for `ms` (a reasoning frame every `every` ms), its signature, then `after`.
const thinkingFor = (ms: number, every: number, after: Uint8Array[]): Piece[] => [
  ...Array.from({ length: Math.round(ms / every) }, (_, i) => ({
    bytes: frame("reasoningContentEvent", { text: `step ${i} ` }),
    waitMs: every,
  })),
  { bytes: frame("reasoningContentEvent", { signature: "SIG" }) },
  ...after.map((bytes) => ({ bytes })),
];
const answer = [frame("assistantResponseEvent", { content: "The answer." }), ...closing()];

function body(pieces: Piece[], signal: AbortSignal | null) {
  let next = 0;
  let dead = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      signal?.addEventListener(
        "abort",
        () => {
          dead = true;
          try {
            controller.error(new DOMException("This operation was aborted", "AbortError"));
          } catch {
            // closed already
          }
        },
        { once: true }
      );
    },
    async pull(controller) {
      const piece = pieces[next++];
      if (!piece) return controller.close();
      if (piece.waitMs) await new Promise((r) => setTimeout(r, piece.waitMs));
      if (!dead) controller.enqueue(piece.bytes);
    },
    cancel() {
      dead = true;
    },
  });
}
const realFetch = globalThis.fetch;
async function withKiro<T>(answers: Piece[][], fn: (sent: Json[]) => Promise<T>): Promise<T> {
  const sent: Json[] = [];
  let index = 0;
  globalThis.fetch = (async (_url: unknown, init: { body?: string; signal?: AbortSignal } = {}) => {
    if (init.signal?.aborted) throw new DOMException("This operation was aborted", "AbortError");
    sent.push(JSON.parse(String(init.body || "{}")));
    const pieces = answers[Math.min(index++, answers.length - 1)];
    return new Response(body(pieces, init.signal ?? null), { status: 200 });
  }) as unknown as typeof fetch;
  try {
    return await fn(sent);
  } finally {
    globalThis.fetch = realFetch;
  }
}

await initTranslators();
const MODEL = "claude-sonnet-5";
const CREDENTIALS = {
  accessToken: "fake-kiro-access-token",
  providerSpecificData: {
    profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/FAKEPROFILE",
    authMethod: "builder-id",
  },
};
const QUIET = { debug() {}, info() {}, warn() {}, error() {} };
const DIRECTIVE = "<thinking_mode>enabled</thinking_mode>";
function kiroBody(withDirective: boolean): Json {
  const request = {
    model: MODEL,
    max_tokens: 4096,
    stream: true,
    messages: [{ role: "user", content: "Why does the build fail?" }],
  };
  const out = translateRequest("claude", "kiro", MODEL, request, true, CREDENTIALS, "kiro") as Json;
  const user = out.conversationState.currentMessage.userInputMessage;
  if (withDirective && !String(user.content).includes(DIRECTIVE))
    user.content = `${DIRECTIVE}<max_thinking_length>4000</max_thinking_length>\n\n${user.content}`;
  return out;
}
const run = (kiro: Json, signal?: AbortSignal, executor = new KiroExecutor()) =>
  executor.execute({
    model: MODEL,
    body: structuredClone(kiro),
    stream: true,
    credentials: CREDENTIALS,
    signal,
    log: QUIET,
    clientResponseFormat: "claude",
  } as never) as Promise<{ response: Response }>;
const client = (response: Response, kiro: Json) =>
  (response.body as ReadableStream<Uint8Array>).pipeThrough(
    createSSEStream({
      targetFormat: "kiro",
      sourceFormat: "claude",
      provider: "kiro",
      model: MODEL,
      body: kiro,
    }) as never
  ) as ReadableStream<Uint8Array>;

// What the client reads and when (ms from the request's start).
async function timeline(stream: ReadableStream<Uint8Array>, t0: number) {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  const seen: Array<{ at: number; type: string }> = [];
  let text = "";
  for (;;) {
    const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
    if (done) break;
    const chunk = dec.decode(value, { stream: true });
    text += chunk;
    for (const m of chunk.matchAll(/^event: (\S+)$/gm))
      seen.push({ at: Date.now() - t0, type: m[1] });
  }
  return { seen, text };
}

// ---- 1. what the client gets while Kiro thinks for 3 s ------------------------------------------
{
  const kiro = kiroBody(false);
  const r = await withKiro([thinkingFor(3000, 100, answer)], async () => {
    const t0 = Date.now();
    const handler = (async () => {
      const { response } = await run(kiro);
      return new Response(client(response, kiro), {
        headers: { "Content-Type": "text/event-stream" },
      });
    })();
    const response = await withEarlyStreamKeepalive(handler, {
      thresholdMs: 200,
      intervalMs: 250,
      keepaliveFrame: ANTHROPIC_PING_FRAME,
    });
    return timeline(response.body as ReadableStream<Uint8Array>, t0);
  });
  const firstReal = r.seen.find((e) => e.type !== "ping");
  const pingsBefore = r.seen.filter(
    (e) => e.type === "ping" && e.at < (firstReal?.at ?? 1e9)
  ).length;
  const firstThinking = r.text.indexOf("thinking_delta");
  write(
    `OBS  Kiro thinks 3.0 s, then answers: the client's first event that is not a ping is ` +
      `${firstReal?.type} at ${firstReal?.at} ms, after ${pingsBefore} pings; ` +
      `the whole answer arrived: ${/The answer\./.test(r.text) && /"stop_reason":"end_turn"/.test(r.text)}`
  );
  check(
    "1. while Kiro streams thinking for 3 s the client gets a real event (message_start, thinking) within 1.5 s, not pings only until the answer part",
    !!firstReal && firstReal.at <= 1500 && firstThinking !== -1,
    `first real event ${firstReal?.type} at ${firstReal?.at} ms after ${pingsBefore} pings`
  );
}

// ---- 2. the handler's upstream start limit over a healthy thinking phase ------------------------
{
  const kiro = kiroBody(false);
  class Limited extends KiroExecutor {
    getTimeoutMs() {
      return 1500;
    }
  }
  const outcome = await withKiro([thinkingFor(3000, 100, answer)], async () => {
    const executor = new Limited();
    const t0 = Date.now();
    try {
      const result = await executeWithUpstreamStartTimeout({
        executor,
        provider: "kiro",
        model: MODEL,
        signal: new AbortController().signal,
        log: QUIET,
        execute: (signal: AbortSignal) => run(kiro, signal, executor),
      });
      const text = await new Response(client(result.response, kiro)).text();
      return { ok: /The answer\./.test(text), at: Date.now() - t0, error: "" };
    } catch (e) {
      return { ok: false, at: Date.now() - t0, error: String((e as Error)?.message || e) };
    }
  });
  check(
    "2. a start limit of 1.5 s does not cut a Kiro request that has been sending thinking all along (3 s of thinking, then the answer)",
    outcome.ok,
    `after ${outcome.at} ms: ${outcome.error || "no answer"}`
  );
}

// ---- 3. a combo's per-target limit over a healthy thinking phase --------------------------------
{
  const kiro = kiroBody(false);
  const outcome = await withKiro([thinkingFor(3000, 100, answer)], async () => {
    const runner = buildTargetTimeoutRunner({
      handleSingleModel: (async (
        _b: unknown,
        _m: string,
        target?: { modelAbortSignal?: AbortSignal }
      ) => {
        const { response } = await run(kiro, target?.modelAbortSignal);
        return new Response(client(response, kiro), { status: 200 });
      }) as never,
      comboTargetTimeoutMs: 1500,
      log: QUIET as never,
    });
    const t0 = Date.now();
    const response = await runner({}, `kiro/${MODEL}`);
    const text = response.status === 200 ? await response.text() : "";
    return { status: response.status, at: Date.now() - t0, ok: /The answer\./.test(text) };
  });
  check(
    "3. a combo target limit of 1.5 s does not time out (524) a Kiro target that has been sending thinking all along",
    outcome.status === 200 && outcome.ok,
    `status ${outcome.status} after ${outcome.at} ms`
  );
}

// ---- 4. what the mend must keep: a refusal after SHORT thinking is still asked again -------------
{
  const kiro = kiroBody(true);
  const r = await withKiro(
    [thinkingFor(200, 50, refusal()), [...answer.map((bytes) => ({ bytes }))]],
    async (sent) => {
      const { response } = await run(kiro);
      const text = await new Response(client(response, kiro)).text();
      return {
        requests: sent.length,
        secondHasDirective: String(
          sent[1]?.conversationState?.currentMessage?.userInputMessage?.content
        ).includes(DIRECTIVE),
        text,
      };
    }
  );
  check(
    "4. a REASONING_EXTRACTION refusal after 0.2 s of thinking is asked once more without the thinking line: the client gets the second answer (end_turn, no refusal stop) and never the refused attempt's signature",
    r.requests === 2 &&
      !r.secondHasDirective &&
      /The answer\./.test(r.text) &&
      !/"signature":"SIG"/.test(r.text) &&
      !/"stop_reason":"refusal"/.test(r.text) &&
      /"stop_reason":"end_turn"/.test(r.text),
    `${r.requests} requests, directive in the second: ${r.secondHasDirective}`
  );
}

// ---- 5. a combo does not hold a Kiro step's thinking -------------------------------------------
// With another step left, the combo's quality check holds a step's thinking until an answer part
// follows (holdReasoning), so a refusal after it can still go to the next step. Kiro handles that
// refusal inside its answer, so for a Kiro step the combo hands the stream on at once: else a
// combo of two Kiro targets stays silent for the whole thinking phase. Other providers keep it.
{
  const { comboStepHoldsReasoning } =
    await import("../../open-sse/services/combo/validateQuality.ts");
  const { handleComboChat } = await import("../../open-sse/services/combo.ts");
  const sse = (event: Json) =>
    enc.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  const thinkingAnswer = (): Piece[] => [
    {
      bytes: sse({
        type: "message_start",
        message: {
          id: "msg_x",
          type: "message",
          role: "assistant",
          model: MODEL,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      }),
    },
    {
      bytes: sse({
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "", signature: "" },
      }),
    },
    ...Array.from({ length: 20 }, (_, i) => ({
      bytes: sse({
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: `step ${i} ` },
      }),
      waitMs: 100,
    })),
    {
      bytes: sse({
        type: "content_block_delta",
        index: 0,
        delta: { type: "signature_delta", signature: "SIG" },
      }),
    },
    { bytes: sse({ type: "content_block_stop", index: 0 }) },
    {
      bytes: sse({
        type: "content_block_start",
        index: 1,
        content_block: { type: "text", text: "" },
      }),
    },
    {
      bytes: sse({
        type: "content_block_delta",
        index: 1,
        delta: { type: "text_delta", text: "The answer." },
      }),
    },
    { bytes: sse({ type: "content_block_stop", index: 1 }) },
    {
      bytes: sse({
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 5 },
      }),
    },
    { bytes: sse({ type: "message_stop" }) },
  ];
  // How long a combo of two targets of one provider takes to hand the first step's stream to the
  // client, when that step thinks for 2 s before its answer.
  const handOn = async (provider: string, strategy: string) => {
    const t0 = Date.now();
    const response = (await handleComboChat({
      body: {
        model: "two-steps",
        stream: true,
        max_tokens: 100,
        messages: [{ role: "user", content: "hi" }],
      },
      combo: {
        name: "two-steps",
        strategy,
        models: [`${provider}/${MODEL}`, `${provider}/${MODEL}`],
        config: { maxRetries: 0 },
      },
      handleSingleModel: (async () =>
        new Response(body(thinkingAnswer(), null), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        })) as never,
      isModelAvailable: async () => true,
      log: QUIET,
      settings: {},
      allCombos: [],
      signal: null,
    } as never)) as Response;
    const at = Date.now() - t0;
    const text = await response.text();
    return { at, ok: response.status === 200 && /The answer\./.test(text) };
  };
  const rows = [];
  for (const strategy of ["priority", "round-robin"]) {
    rows.push({
      strategy,
      kiro: await handOn("kiro", strategy),
      other: await handOn("openai", strategy),
    });
  }
  check(
    "5. a combo of two Kiro steps hands the first step's stream on at once while it thinks (priority and round-robin); a step of another provider is still held until its answer part",
    rows.every((r) => r.kiro.ok && r.kiro.at < 1000 && r.other.ok && r.other.at >= 1900),
    JSON.stringify(rows)
  );
  check(
    "5. the combo's rule: hold thinking only with another step left, never for Kiro (kiro, amazon-q)",
    comboStepHoldsReasoning("openai", true) &&
      !comboStepHoldsReasoning("openai", false) &&
      !comboStepHoldsReasoning("kiro", true) &&
      !comboStepHoldsReasoning("amazon-q", true),
    ""
  );
}

if (failed) process.exitCode = 1;
