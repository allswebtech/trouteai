// A Grok web answer that fails inside the stream (open-sse/executors/grok-web.ts
// buildStreamingResponse). Grok sent an error event, or its body broke off, after part of the
// answer; the executor put "[Error: ...]" into the answer text and ended with finish_reason
// "stop" and [DONE], so a coding agent took half an answer as a whole one. An answer that fails
// inside a stream stays an error (AGENTS.md). Fake Grok answers only; no network.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-grok-stream-error.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { GrokWebExecutor } = await import("../../open-sse/executors/grok-web.ts");
const { __setTlsFetchOverrideForTesting } =
  await import("../../open-sse/services/grokTlsClient.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
}

const enc = new TextEncoder();
const token = (text: string) => JSON.stringify({ result: { response: { token: text } } }) + "\n";

// A fake Grok body: the given lines, then either an end or a broken connection.
function grokBody(lines: string[], breakOff = false): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      for (const line of lines) c.enqueue(enc.encode(line));
      if (breakOff) c.error(new Error("socket hang up"));
      else c.close();
    },
  });
}

async function run(lines: string[], breakOff = false) {
  __setTlsFetchOverrideForTesting(async () => ({
    status: 200,
    headers: new Headers(),
    text: null,
    body: grokBody(lines, breakOff),
  }));
  const executor = new GrokWebExecutor();
  const result = await executor.execute({
    model: "fast",
    body: { messages: [{ role: "user", content: "Hi" }] },
    stream: true,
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
  const r = await run([token("Hello"), token(" there")]);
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
    token("Hello"),
    JSON.stringify({ error: { message: "upstream overloaded", code: 13 } }) + "\n",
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
  const r = await run([token("Hello")], true);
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
}

__setTlsFetchOverrideForTesting(null);
process.exit(failed > 0 ? 1 : 0);
