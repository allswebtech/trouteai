// An Anthropic "error" event from ZenMux Free (open-sse/executors/zenmux-free.ts). Both paths
// skipped it: a streamed answer ended with [DONE] as if it were whole, and an answer that is
// not streamed came back as a 200 with part of the text and finish_reason "stop". An answer
// that fails stays an error (AGENTS.md). Fake ZenMux answers only; no network.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-zenmux-error-event.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { ZenmuxFreeExecutor } = await import("../../open-sse/executors/zenmux-free.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
}

const enc = new TextEncoder();
const ev = (obj: Record<string, unknown>) =>
  `event: ${String(obj.type)}\ndata: ${JSON.stringify(obj)}\n\n`;
const text = (t: string) =>
  ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } });
const end = [
  ev({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
  ev({ type: "message_stop" }),
];
const failure = ev({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } });
const realFetch = globalThis.fetch;

// The fake is set after the import, so the app's own fetch wrapper cannot keep the real one.
async function run(lines: string[], stream: boolean) {
  globalThis.fetch = (async () =>
    new Response(
      new ReadableStream({
        // One event per read, a moment apart, as on a real network.
        async pull(c) {
          await new Promise((r) => setTimeout(r, 20));
          const next = lines.shift();
          if (next !== undefined) c.enqueue(enc.encode(next));
          else c.close();
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } }
    )) as typeof fetch;
  try {
    const result = await new ZenmuxFreeExecutor().execute({
      model: "shop-model",
      body: { model: "shop-model", messages: [{ role: "user", content: "Hi" }] },
      stream,
      credentials: { apiKey: "ctoken=alpha; session=example" },
      signal: null,
      log: null,
    } as never);
    const reader = result.response.body!.getReader();
    const dec = new TextDecoder();
    let out = "";
    let error: unknown = null;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        out += dec.decode(value, { stream: true });
      }
    } catch (err) {
      error = err;
    }
    return { status: result.response.status, text: out, error };
  } finally {
    globalThis.fetch = realFetch;
  }
}

{
  const r = await run([text("Hello"), text(" there"), ...end], true);
  check(
    "a whole streamed answer keeps its text and ends with [DONE] as before",
    !r.error &&
      r.text.includes('"content":"Hello"') &&
      r.text.includes('"content":" there"') &&
      r.text.endsWith("data: [DONE]\n\n"),
    r.error ? String(r.error) : r.text.slice(-120)
  );
}
{
  const r = await run([text("Hello"), failure], true);
  check("an error event in a streamed answer ends the stream as an error", r.error !== null);
  check("the streamed error keeps the upstream reason", String(r.error).includes("Overloaded"));
  check("the part sent before the error reached the client", r.text.includes('"content":"Hello"'));
}
{
  const r = await run([text("Hello"), text(" there"), ...end], false);
  check(
    "a whole answer that is not streamed is unchanged",
    r.status === 200 && r.text.includes('"content":"Hello there"'),
    `${r.status} ${r.text.slice(0, 160)}`
  );
}
{
  const r = await run([text("Hello"), failure], false);
  check(
    "an error event in an answer that is not streamed answers 502, not 200",
    r.status === 502 && r.text.includes("Overloaded"),
    `${r.status} ${r.text.slice(0, 160)}`
  );
}
process.exit(failed ? 1 : 0);
