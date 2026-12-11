// The usage record's time to the first token (usage_history.ttft_ms) is the time from the
// request's arrival to the first answer event sent to the client (thinking counts), not the
// total time. A streamed Kiro answer that thinks at once and finishes 1.5 s later goes through
// the client stream pipeline (createSSEStream), and its completion is recorded as chatCore
// records it (recordStreamingUsageStats); the row must say a first token well before the end.
// Fake data only; no network; a throwaway database (run.sh sets DATA_DIR). Run from the
// repository root:
//   sh tests/checks/run.sh check-usage-ttft.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { KiroExecutor } = await import("../../open-sse/executors/kiro.ts");
const { crc32 } = await import("../../open-sse/executors/kiro/eventstream.ts");
const { initTranslators } = await import("../../open-sse/translator/index.ts");
const { createSSEStream } = await import("../../open-sse/utils/stream.ts");
const { recordStreamingUsageStats } =
  await import("../../open-sse/handlers/chatCore/streamingUsageStats.ts");
const { requestTtftMs } = await import("../../open-sse/utils/streamTiming.ts");
const { getDbInstance } = await import("../../src/lib/db/core.ts");
await initTranslators();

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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MODEL = "claude-sonnet-5";

const startTime = Date.now();
const pieces: Array<[Uint8Array, number]> = [
  [frame("reasoningContentEvent", { text: "Thinking first." }), 0],
  [frame("reasoningContentEvent", { signature: "SIG" }), 500],
  [frame("assistantResponseEvent", { content: "The answer." }), 1000],
  [frame("metadataEvent", { stopReason: "END_TURN" }), 0],
  [frame("contextUsageEvent", { contextUsagePercentage: 1 }), 0],
];
const upstream = new Response(
  new ReadableStream<Uint8Array>({
    async start(c) {
      for (const [bytes, wait] of pieces) {
        if (wait) await sleep(wait);
        c.enqueue(bytes);
      }
      c.close();
    },
  })
);
let completed: any = null;
// The time from the request's arrival to the stream's start (chatCore adds it the same way).
const streamOffsetMs = Date.now() - startTime;
const sse = new KiroExecutor().transformEventStreamToSSE(upstream, MODEL, {
  answerFormat: "claude",
});
await new Response(
  (sse.body as ReadableStream<Uint8Array>).pipeThrough(
    createSSEStream({
      targetFormat: "kiro",
      sourceFormat: "claude",
      provider: "kiro",
      model: MODEL,
      body: { model: MODEL, messages: [{ role: "user", content: "hi" }] },
      onComplete: (payload) => {
        completed = payload;
      },
    }) as never
  )
).text();
const endedAt = Date.now();
const ttft = requestTtftMs(streamOffsetMs, completed?.firstOutputMs);
check(
  "the stream pipeline reports when its first answer event went to the client",
  typeof completed?.firstOutputMs === "number" &&
    typeof ttft === "number" &&
    ttft >= 0 &&
    ttft < 400,
  `${ttft ?? "none"} ms after the start`
);

recordStreamingUsageStats(completed?.usage ?? { prompt_tokens: 10, completion_tokens: 5 }, {
  provider: "kiro",
  model: MODEL,
  streamStatus: 200,
  startTime,
  ttft: ttft ?? 0,
  streamErrorCode: null,
  connectionId: "check-connection",
  apiKeyInfo: null,
  effectiveServiceTier: null as never,
  isCombo: false,
  comboStrategy: null,
  requestId: "check-ttft-1",
});
let row: any = null;
for (let i = 0; i < 50 && !row; i++) {
  await sleep(50);
  row = getDbInstance()
    .prepare("SELECT ttft_ms, latency_ms FROM usage_history WHERE request_id = ?")
    .get("check-ttft-1");
}
check(
  "the usage record of a streamed answer: ttft_ms is the time to the first answer event (thinking), well below the total time",
  !!row &&
    row.ttft_ms > 0 &&
    row.ttft_ms < 400 &&
    row.latency_ms >= 1400 &&
    row.ttft_ms < row.latency_ms,
  JSON.stringify({ row, total: endedAt - startTime })
);

if (failed) process.exitCode = 1;
