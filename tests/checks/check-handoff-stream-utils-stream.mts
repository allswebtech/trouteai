// stream.ts end of stream:
//  - the answer body handed to onComplete (call log, semantic cache) keeps the upstream's own
//    finish reason when the turn was cut or blocked ("length", "content_filter"), passthrough and
//    translated, both Kiro paths; a normal end stays "stop" / "tool_calls";
//  - a finish chunk whose usage is rebuilt keeps prompt_tokens_details.cache_creation_in_prompt;
//  - a Gemini/Antigravity stream that ends without a finishReason and without the upstream's own
//    [DONE] ends with the 502 stream_early_eof error for Chat and Responses clients; with [DONE]
//    it ends normally with finish_reason "stop"; a Claude client keeps its own cut handling.
// Fake data only; no network.
//   sh tests/checks/run.sh check-handoff-stream-utils-stream.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { createSSEStream } = await import("../../open-sse/utils/stream.ts");
const { initTranslators } = await import("../../open-sse/translator/index.ts");
const { KiroExecutor } = await import("../../open-sse/executors/kiro.ts");
const { crc32 } = await import("../../open-sse/executors/kiro/eventstream.ts");
const { streamBodyFinishReason, noteChunkFinishReason } =
  await import("../../open-sse/utils/streamBodyFinishReason.ts");
const { carryCacheCreationMarker } = await import("../../open-sse/utils/usageTracking.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
type Json = any;
const REQUEST = { messages: [{ role: "user", content: "hi" }] };
const sseOf = (events: unknown[], tail = "") =>
  events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + tail;

type RunResult = { text: string; complete: Json; failure: Json; errored: boolean };
async function run(
  input: string | ReadableStream<Uint8Array>,
  opts: Record<string, unknown>
): Promise<RunResult> {
  let complete: Json = null;
  let failure: Json = null;
  const upstream =
    typeof input === "string" ? (new Response(input).body as ReadableStream<Uint8Array>) : input;
  const out = upstream.pipeThrough(
    createSSEStream({
      provider: "fake",
      model: "fake-model",
      body: REQUEST,
      onComplete: (p: Json) => {
        complete = p;
      },
      onFailure: (p: Json) => {
        failure = p;
        return false;
      },
      ...opts,
    }) as never
  );
  let text = "";
  let errored = false;
  const reader = (out as ReadableStream<Uint8Array>).getReader();
  const dec = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += dec.decode(value, { stream: true });
    }
  } catch {
    errored = true;
  }
  return { text, complete, failure, errored };
}
const bodyFinish = (r: RunResult) => r.complete?.responseBody?.choices?.[0]?.finish_reason;
const dataLines = (text: string) =>
  text
    .split("\n")
    .filter((l) => l.startsWith("data: {"))
    .map((l) => JSON.parse(l.slice(6)));

// ── the helpers ─────────────────────────────────────────────────────────────────────────
check(
  "streamBodyFinishReason: abnormal kept, normal by tool calls",
  streamBodyFinishReason("length", false) === "length" &&
    streamBodyFinishReason("content_filter", true) === "content_filter" &&
    streamBodyFinishReason("stop", true) === "tool_calls" &&
    streamBodyFinishReason("tool_calls", false) === "stop" &&
    streamBodyFinishReason("end_turn", false) === "stop" &&
    streamBodyFinishReason(null, false) === "stop" &&
    streamBodyFinishReason("", true) === "tool_calls" &&
    streamBodyFinishReason(7, false) === "stop"
);
check(
  "noteChunkFinishReason: a later stop does not hide an earlier cut",
  noteChunkFinishReason(noteChunkFinishReason(null, [{ finish_reason: "length" }]), [
    { finish_reason: "stop" },
  ]) === "length" &&
    noteChunkFinishReason(null, [{ finish_reason: "stop" }, { finish_reason: "length" }]) ===
      "length" &&
    noteChunkFinishReason("stop", [{ finish_reason: null }]) === "stop" &&
    noteChunkFinishReason(null, "x") === null
);
check(
  "carryCacheCreationMarker: kept on the same prompt total, not on a different one",
  carryCacheCreationMarker(
    { prompt_tokens: 100, prompt_tokens_details: { cache_creation_in_prompt: false } },
    { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 5 } }
  ).prompt_tokens_details.cache_creation_in_prompt === false &&
    (
      carryCacheCreationMarker(
        { prompt_tokens: 100, prompt_tokens_details: { cache_creation_in_prompt: false } },
        { prompt_tokens: 101 }
      ) as Json
    ).prompt_tokens_details === undefined &&
    carryCacheCreationMarker(null, { a: 1 }).a === 1
);

// Per-chunk cost of noting the finish reason (runs on every Chat chunk of a stream).
{
  const choices = [{ index: 0, delta: { content: "x" }, finish_reason: null }];
  const N = 200_000;
  let kept: string | null = null;
  const t0 = performance.now();
  for (let i = 0; i < N; i++) kept = noteChunkFinishReason(kept, choices);
  const nsPerChunk = ((performance.now() - t0) * 1e6) / N;
  check(
    `noting the finish reason costs ${nsPerChunk.toFixed(0)} ns per chunk (limit 2000)`,
    nsPerChunk < 2000 && kept === null
  );
}

// ── OpenAI passthrough ──────────────────────────────────────────────────────────────────
const chunk = (delta: unknown, finish: string | null = null, extra: Json = {}) => ({
  id: "chatcmpl-fake1",
  object: "chat.completion.chunk",
  model: "fake-model",
  choices: [{ index: 0, delta, finish_reason: finish }],
  ...extra,
});
const passthrough = { mode: "passthrough", sourceFormat: "openai", targetFormat: "openai" };
for (const [reason, tools, want] of [
  ["length", false, "length"],
  ["content_filter", false, "content_filter"],
  ["stop", false, "stop"],
  ["stop", true, "tool_calls"],
  ["tool_calls", true, "tool_calls"],
  ["length", true, "length"],
] as const) {
  const toolDelta = {
    tool_calls: [
      { index: 0, id: "call_1", type: "function", function: { name: "f", arguments: "{}" } },
    ],
  };
  const r = await run(
    sseOf([
      chunk({ role: "assistant", content: "Hi" }),
      ...(tools ? [chunk(toolDelta)] : []),
      chunk({}, reason),
    ]) + "data: [DONE]\n\n",
    passthrough
  );
  check(
    `passthrough ${reason}${tools ? " with tool calls" : ""}: body finish_reason ${want}`,
    r.complete?.status === 200 && bodyFinish(r) === want,
    String(bodyFinish(r))
  );
}
{
  // The finish chunk is the last frame, without a trailing newline (the flush path).
  const r = await run(
    sseOf([chunk({ role: "assistant", content: "Hi" })]) +
      `data: ${JSON.stringify(chunk({}, "content_filter"))}`,
    passthrough
  );
  check(
    "passthrough: a last finish frame without a newline keeps content_filter",
    bodyFinish(r) === "content_filter",
    String(bodyFinish(r))
  );
}
{
  // The upstream (a chained gateway) marks the cache write as outside prompt_tokens.
  const usage = {
    prompt_tokens: 100,
    completion_tokens: 5,
    total_tokens: 105,
    prompt_tokens_details: { cache_creation_tokens: 40, cache_creation_in_prompt: false },
  };
  const r = await run(
    sseOf([chunk({ role: "assistant", content: "Hi" }), chunk({}, "stop", { usage })]) +
      "data: [DONE]\n\n",
    passthrough
  );
  const finish = dataLines(r.text).find((c) => c.choices?.[0]?.finish_reason);
  check(
    "passthrough: the rebuilt finish usage keeps cache_creation_in_prompt false",
    finish?.usage?.prompt_tokens_details?.cache_creation_in_prompt === false,
    JSON.stringify(finish?.usage ?? null)
  );
}

// ── Claude provider, OpenAI client (translated) ─────────────────────────────────────────
const claudeEvents = (stopReason: string, usage: Json = { input_tokens: 10, output_tokens: 3 }) => [
  {
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "fake-model",
      content: [],
      usage: { input_tokens: usage.input_tokens, output_tokens: 1, ...usage },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: stopReason }, usage },
  { type: "message_stop" },
];
const claudeToOpenAI = { targetFormat: "claude", sourceFormat: "openai" };
for (const [stop, want] of [
  ["max_tokens", "length"],
  ["end_turn", "stop"],
  ["refusal", "content_filter"],
] as const) {
  const r = await run(sseOf(claudeEvents(stop)), claudeToOpenAI);
  check(
    `translated Claude ${stop}: body finish_reason ${want}`,
    r.complete?.status === 200 && bodyFinish(r) === want,
    String(bodyFinish(r))
  );
}
{
  const usage = {
    input_tokens: 100,
    output_tokens: 5,
    cache_creation_input_tokens: 40,
    cache_read_input_tokens: 0,
  };
  const r = await run(sseOf(claudeEvents("end_turn", usage)), claudeToOpenAI);
  const finish = dataLines(r.text).find((c) => c.choices?.[0]?.finish_reason);
  check(
    "translated Claude: the finish usage says the cache write is outside prompt_tokens",
    finish?.usage?.prompt_tokens === 100 &&
      finish?.usage?.prompt_tokens_details?.cache_creation_tokens === 40 &&
      finish?.usage?.prompt_tokens_details?.cache_creation_in_prompt === false,
    JSON.stringify(finish?.usage ?? null)
  );
}

// ── Kiro, both paths ────────────────────────────────────────────────────────────────────
{
  const enc = new TextEncoder();
  const frame = (type: string, payload: unknown): Uint8Array => {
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
  };
  const frames = (stopReason: string) => [
    frame("assistantResponseEvent", { content: "Part of the answer" }),
    frame("metadataEvent", { stopReason }),
    frame("contextUsageEvent", { contextUsagePercentage: 1 }),
    frame("meteringEvent", { unit: "credit", usage: 0.1 }),
  ];
  const MODEL = "claude-sonnet-5";
  const kiro = async (stopReason: string, claude: boolean) => {
    const raw = new ReadableStream<Uint8Array>({
      start(c) {
        for (const f of frames(stopReason)) c.enqueue(f);
        c.close();
      },
    });
    const sse = new KiroExecutor().transformEventStreamToSSE(new Response(raw), MODEL, {
      ...(claude ? { answerFormat: "claude" } : {}),
      limits: null,
    });
    return run(sse.body as ReadableStream<Uint8Array>, {
      targetFormat: "kiro",
      sourceFormat: claude ? "claude" : "openai",
      provider: "kiro",
      model: MODEL,
      body: { model: MODEL, max_tokens: 100, ...REQUEST },
    });
  };
  for (const claude of [true, false]) {
    const path = claude ? "Claude path" : "OpenAI path";
    const cut = await kiro("MAX_TOKENS", claude);
    check(
      `Kiro ${path}: MAX_TOKENS gives body finish_reason length`,
      cut.complete?.status === 200 && bodyFinish(cut) === "length",
      `${bodyFinish(cut)} status=${cut.complete?.status}`
    );
    const done = await kiro("END_TURN", claude);
    check(
      `Kiro ${path}: END_TURN gives body finish_reason stop`,
      done.complete?.status === 200 && bodyFinish(done) === "stop",
      String(bodyFinish(done))
    );
  }
}

// ── Gemini / Antigravity end of stream ──────────────────────────────────────────────────
const gem = (parts: unknown[], finishReason?: string, usage = true) => ({
  candidates: [{ content: { role: "model", parts }, ...(finishReason ? { finishReason } : {}) }],
  ...(usage
    ? { usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 } }
    : {}),
  modelVersion: "gemini-x",
  responseId: "resp-1",
});
const wrap = (target: string, e: Json) => (target === "antigravity" ? { response: e } : e);
for (const target of ["gemini", "antigravity"]) {
  const events = (finish?: string) =>
    [gem([{ text: "Hel" }]), gem([{ text: "lo" }], finish)].map((e) => wrap(target, e));
  for (const source of ["openai", "openai-responses"]) {
    const opts = { targetFormat: target, sourceFormat: source };
    const label = `${target} -> ${source}`;
    const cut = await run(sseOf(events()), opts);
    check(
      `${label}: no finishReason, no [DONE]: 502 stream_early_eof`,
      cut.complete?.status === 502 &&
        cut.complete?.errorCode === "stream_early_eof" &&
        cut.failure?.code === "stream_early_eof",
      `status=${cut.complete?.status} code=${cut.complete?.errorCode}`
    );
    if (source === "openai") {
      check(
        `${label}: the cut stream does not end with a normal [DONE]`,
        !cut.text.includes("data: [DONE]") && !/"finish_reason":"stop"/.test(cut.text),
        cut.text.replace(/\n+/g, " ").slice(-200)
      );
    } else {
      check(
        `${label}: the cut stream does not end as completed`,
        !/"status":"completed"/.test(cut.text),
        cut.text.replace(/\n+/g, " ").slice(-200)
      );
    }
    for (const [how, tail] of [
      ["[DONE] line", "data: [DONE]\n\n"],
      ["[DONE] without a newline", "data: [DONE]"],
    ] as const) {
      const done = await run(sseOf(events(), tail), opts);
      const ok =
        source === "openai"
          ? /"finish_reason":"stop"/.test(done.text) && done.text.includes("data: [DONE]")
          : /response\.completed/.test(done.text) && /"status":"completed"/.test(done.text);
      check(
        `${label}: no finishReason, ${how}: ends normally`,
        done.complete?.status === 200 && !done.errored && ok,
        `status=${done.complete?.status} ${done.text.replace(/\n+/g, " ").slice(-160)}`
      );
    }
    const finished = await run(sseOf(events("STOP")), opts);
    check(
      `${label}: finishReason STOP, no [DONE]: ends normally`,
      finished.complete?.status === 200 && !finished.errored,
      `status=${finished.complete?.status}`
    );
    const maxTokens = await run(sseOf(events("MAX_TOKENS")), opts);
    check(
      `${label}: finishReason MAX_TOKENS: status 200, body finish_reason length`,
      maxTokens.complete?.status === 200 && bodyFinish(maxTokens) === "length",
      `status=${maxTokens.complete?.status} finish=${bodyFinish(maxTokens)}`
    );
  }
  // No content at all: nothing to call cut.
  const empty = await run("", { targetFormat: target, sourceFormat: "openai" });
  check(
    `${target}: an empty stream is not flagged as cut`,
    empty.complete?.errorCode !== "stream_early_eof",
    String(empty.complete?.errorCode)
  );
  // A Claude client is left to its own translator (the direct Gemini -> Claude one): the
  // end-of-stream rule here does not touch it.
  const claudeCut = await run(sseOf(events()), { targetFormat: target, sourceFormat: "claude" });
  check(
    `${target} -> claude: the Gemini end-of-stream rule does not apply`,
    claudeCut.complete?.errorCode !== "stream_early_eof" && !claudeCut.failure,
    String(claudeCut.complete?.errorCode)
  );
}

process.stdout.write(failed ? `\n${failed} FAILED\n` : "\nall passed\n");
process.exit(failed ? 1 : 0);
