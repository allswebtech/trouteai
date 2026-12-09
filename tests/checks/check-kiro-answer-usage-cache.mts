// A Kiro usage frame that carries only cache counts (an answer served entirely from Kiro's
// prompt cache) is no longer dropped: its cache_read / cache_creation counts are kept and the
// prompt total is filled from the context-usage share. A usage frame that uses the OpenAI
// spelling (prompt_tokens / completion_tokens) instead of the Bedrock one (inputTokens /
// outputTokens) is read too. Normal frames with both input and output are unchanged. Fake data
// only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-kiro-answer-usage-cache.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { KiroExecutor } = await import("../../open-sse/executors/kiro.ts");
const { crc32 } = await import("../../open-sse/executors/kiro/eventstream.ts");
const { ensureKiroUsage } = await import("../../open-sse/executors/kiro/answer.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
type Json = any;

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
const bodyStream = (frames: Uint8Array[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const f of frames) c.enqueue(f);
      c.close();
    },
  });

const MODEL = "claude-sonnet-5";

// Drive frames through the executor's reader as OpenAI chunks and return the usage on the
// final chunk (the writer always carries it when state.usage is set).
async function usageOf(frames: Uint8Array[]): Promise<Json | null> {
  const sse = await new Response(
    new KiroExecutor().transformEventStreamToSSE(new Response(bodyStream(frames)), MODEL, {})
      .body as ReadableStream<Uint8Array>
  ).text();
  const chunks = sse
    .split("\n")
    .filter((l) => l.startsWith("data: {"))
    .map((l) => {
      try {
        return JSON.parse(l.slice(6));
      } catch {
        return null;
      }
    })
    .filter(Boolean) as Json[];
  const withUsage = chunks.find((c) => c.usage);
  return withUsage ? withUsage.usage : null;
}

// (A) A frame with only cache counts, plus a context-usage share. The cache count survives and
// the prompt is filled from the share. Without the fix the cache-only frame was dropped, so the
// usage carried no cache_read_input_tokens.
{
  const u = await usageOf([
    frame("assistantResponseEvent", { content: "hi" }),
    frame("metricsEvent", { cacheReadInputTokens: 1234 }),
    frame("contextUsageEvent", { contextUsagePercentage: 10 }),
    frame("metadataEvent", { stopReason: "END_TURN" }),
  ]);
  check("cache-only frame keeps its cache count", !!u && u.cache_read_input_tokens === 1234,
    JSON.stringify(u));
  check("cache-only frame fills the prompt from the context share", !!u && u.prompt_tokens > 0,
    JSON.stringify(u));
}

// (B) A frame that uses the OpenAI spelling (prompt_tokens / completion_tokens), no context
// share. Without the fix only inputTokens / outputTokens were read, so the counts were lost.
{
  const u = await usageOf([
    frame("metricsEvent", { prompt_tokens: 777, completion_tokens: 42 }),
    frame("metadataEvent", { stopReason: "END_TURN" }),
  ]);
  check("prompt_tokens / completion_tokens spelling is read",
    !!u && u.prompt_tokens === 777 && u.completion_tokens === 42, JSON.stringify(u));
}

// (C) A normal frame with input, output and a cache count is unchanged (regression guard).
{
  const u = await usageOf([
    frame("metricsEvent", { inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 10 }),
    frame("metadataEvent", { stopReason: "END_TURN" }),
  ]);
  check("a normal usage frame is unchanged",
    !!u && u.prompt_tokens === 100 && u.completion_tokens === 50 && u.cache_read_input_tokens === 10,
    JSON.stringify(u));
}

// (D) metadataEvent.usage that carries only a cache count (no input), used as the last-resort
// source: its cache count is kept instead of the whole frame being dropped.
{
  const st: Json = {
    metadataUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 500, cacheCreationTokens: 0 },
    contextWindowTokens: 1000000,
  };
  ensureKiroUsage(st, MODEL);
  check("metadata cache-only usage is kept",
    !!st.usage && st.usage.cache_read_input_tokens === 500 && st.usage.prompt_tokens === 0,
    JSON.stringify(st.usage));
}

// (E) metadataEvent.usage with a real input count still reports that input (regression guard).
{
  const st: Json = {
    metadataUsage: { inputTokens: 200, outputTokens: 30, cacheReadTokens: 0, cacheCreationTokens: 0 },
    contextWindowTokens: 1000000,
  };
  ensureKiroUsage(st, MODEL);
  check("metadata input count is still read",
    !!st.usage && st.usage.prompt_tokens === 200 && st.usage.completion_tokens === 30,
    JSON.stringify(st.usage));
}

process.stdout.write(failed ? `\n${failed} FAILED\n` : `\nall passed\n`);
process.exit(failed ? 1 : 0);
