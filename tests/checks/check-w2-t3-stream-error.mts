// A t3.chat answer whose body breaks off inside the stream (open-sse/executors/t3-chat-web.ts
// transformTSSStream). The read error was swallowed and the stream ended with finish_reason
// "stop" and [DONE], so a coding agent took half an answer as a whole one. An answer that fails
// inside a stream stays an error (AGENTS.md). Fake t3.chat answers only; no network.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-t3-stream-error.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { T3ChatWebExecutor } = await import("../../open-sse/executors/t3-chat-web.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
}

const enc = new TextEncoder();
const realFetch = globalThis.fetch;
async function run(lines: string[], breakOff = false) {
  globalThis.fetch = (async () =>
    new Response(
      new ReadableStream({
        // One line per read. A break comes a moment after the last line, as on a real
        // network, so the client has read the lines before it.
        async pull(c) {
          const next = lines.shift();
          if (next !== undefined) c.enqueue(enc.encode(next));
          else if (breakOff) {
            await new Promise((r) => setTimeout(r, 50));
            c.error(new Error("socket hang up"));
          } else c.close();
        },
      }),
      { status: 200, headers: { "content-type": "application/x-ndjson" } }
    )) as typeof fetch;
  try {
    const result = await new T3ChatWebExecutor().execute({
      model: "shop-model",
      body: { messages: [{ role: "user", content: "Hi" }] },
      stream: true,
      credentials: { apiKey: "convex-session-id=alpha; session=example" },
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
    return { text, error };
  } finally {
    globalThis.fetch = realFetch;
  }
}

{
  const r = await run(['{"text":"Hello"}\n', '{"text":" there"}\n', '{"type":"done"}\n']);
  check(
    "a whole answer keeps its text and ends with stop and [DONE] as before",
    !r.error &&
      r.text.includes('"content":"Hello"') &&
      r.text.includes('"content":" there"') &&
      r.text.includes('"finish_reason":"stop"') &&
      r.text.endsWith("data: [DONE]\n\n"),
    r.error ? String(r.error) : r.text.slice(-120)
  );
}
{
  const r = await run(['{"text":"Hello"}\n'], true);
  check("a body that breaks off ends the stream as an error", r.error !== null);
  check(
    "a body that breaks off gives no stop finish",
    !r.text.includes('"finish_reason":"stop"'),
    r.text.slice(-160)
  );
  check("the part sent before the break reached the client", r.text.includes('"content":"Hello"'));
}
{
  const r = await run(['{"text":"Hello"}\n']);
  check(
    "a body that ends without a done marker still ends with stop as before",
    !r.error && r.text.includes('"finish_reason":"stop"'),
    r.error ? String(r.error) : ""
  );
}
process.exit(failed ? 1 : 0);
