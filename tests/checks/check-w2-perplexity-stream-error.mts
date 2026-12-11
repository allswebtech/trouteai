// A Perplexity web answer that fails inside the stream (open-sse/executors/perplexity-web.ts
// buildStreamingResponse). Perplexity sent an error event, or its body broke off, after part of
// the answer; the executor put "[Error: ...]" or "[Stream error: ...]" into the answer text and
// ended with finish_reason "stop" and [DONE], so a coding agent took half an answer as a whole
// one. An answer that fails inside a stream stays an error (AGENTS.md). Fake Perplexity answers
// only; no network.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-perplexity-stream-error.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { PerplexityWebExecutor } = await import("../../open-sse/executors/perplexity-web.ts");
const { __setTlsFetchOverrideForTesting } =
  await import("../../open-sse/services/perplexityTlsClient.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
}

const enc = new TextEncoder();
const frame = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`;
const answer = (chunks: string[], status?: string) =>
  frame({
    ...(status ? { status } : {}),
    blocks: [{ intended_usage: "ask_text", markdown_block: { chunks } }],
  });

// A fake Perplexity body: the given frames, then either an end or a broken connection.
function pplxBody(frames: string[], breakOff = false): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      for (const f of frames) c.enqueue(enc.encode(f));
      if (breakOff) c.error(new Error("socket hang up at /srv/shop/tls.sock"));
      else c.close();
    },
  });
}

async function run(frames: string[], breakOff = false, stream = true) {
  __setTlsFetchOverrideForTesting(async () => ({
    status: 200,
    headers: new Headers(),
    text: null,
    body: pplxBody(frames, breakOff),
  }));
  const executor = new PerplexityWebExecutor();
  const result = await executor.execute({
    model: "pplx-auto",
    body: { messages: [{ role: "user", content: "Hi" }] },
    stream,
    credentials: { apiKey: "shop-session" },
    signal: null,
    log: null,
  } as never);
  const reader = result.response.body!.getReader();
  const dec = new TextDecoder();
  let text = "";
  let error: unknown = null;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      text += dec.decode(value, { stream: true });
    }
  } catch (err) {
    error = err;
  }
  return { status: result.response.status, text, error };
}

{
  const r = await run([
    answer(["Hello"]),
    answer(["Hello", " there"], "COMPLETED"),
    "event: end_of_stream\n",
  ]);
  check(
    "a whole answer ends with stop and [DONE] as before",
    !r.error && r.text.includes('"finish_reason":"stop"') && r.text.endsWith("data: [DONE]\n\n"),
    r.error ? String(r.error) : ""
  );
  check(
    "a whole answer keeps its text",
    r.text.includes('"content":"Hello"') && r.text.includes('"content":" there"')
  );
}
{
  const r = await run([
    answer(["Hello"]),
    frame({ error_code: "OVERLOADED", error_message: "upstream overloaded" }),
  ]);
  check("an error event after part of the answer ends the stream as an error", r.error !== null);
  check(
    "an error event after part of the answer gives no stop finish",
    !r.text.includes('"finish_reason":"stop"'),
    r.text.slice(-160)
  );
  check("the error text is not put into the answer", !r.text.includes("[Error:"));
  check("the part sent before the error reached the client", r.text.includes('"content":"Hello"'));
}
{
  const r = await run([answer(["Hello"])], true);
  // The fake body errors at once, which drops the queued chunk: nothing went out before the
  // failure, so the executor may answer with an error event instead of failing the stream.
  check(
    "a body that breaks off ends the stream as an error",
    r.error !== null || /"error":\{/.test(r.text),
    String(r.error ?? r.text.slice(-160))
  );
  check(
    "a body that breaks off gives no stop finish",
    !r.text.includes('"finish_reason":"stop"'),
    r.text.slice(-160)
  );
  check(
    "the raw read error is not put into the answer",
    !r.text.includes("[Stream error:") && !r.text.includes("/srv/shop"),
    r.text.slice(-160)
  );
}
{
  const r = await run([answer(["Hello"]), answer(["Hello", " there"], "COMPLETED")], false, false);
  check(
    "an answer that is not streamed is unchanged",
    r.status === 200 && r.text.includes('"content":"Hello there"'),
    `${r.status} ${r.text.slice(0, 160)}`
  );
}
{
  const r = await run(
    [frame({ error_code: "OVERLOADED", error_message: "upstream overloaded" })],
    false,
    false
  );
  check(
    "an error in an answer that is not streamed is still 502",
    r.status === 502 && r.text.includes("upstream overloaded"),
    `${r.status} ${r.text.slice(0, 160)}`
  );
}
__setTlsFetchOverrideForTesting(null);
process.exit(failed ? 1 : 0);
