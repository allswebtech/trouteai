// A Yuanbao web answer whose body breaks off inside the stream (open-sse/executors/yuanbao-web.ts
// transformYuanbaoStream). The read error was only logged and the stream still ended with
// finish_reason "stop" and [DONE], so a coding agent took half an answer as a whole one. An
// answer that fails inside a stream stays an error (AGENTS.md). Fake Yuanbao answers only; no
// network.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-yuanbao-stream-error.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { YuanbaoWebExecutor } = await import("../../open-sse/executors/yuanbao-web.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
}

const enc = new TextEncoder();
const text = (msg: string) => `data: ${JSON.stringify({ type: "text", msg })}\n\n`;
const realFetch = globalThis.fetch;

async function run(lines: string[], breakOff = false) {
  globalThis.fetch = (async (url: unknown) => {
    if (String(url).includes("/conversation/create")) {
      return new Response(JSON.stringify({ id: "conv-shop" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(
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
      { status: 200, headers: { "content-type": "text/event-stream" } }
    );
  }) as typeof fetch;
  try {
    const result = await new YuanbaoWebExecutor().execute({
      model: "deepseek-v3",
      body: { messages: [{ role: "user", content: "Hi" }] },
      stream: true,
      credentials: { apiKey: "hy_user=alpha; hy_token=example" },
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
    return { text: out, error };
  } finally {
    globalThis.fetch = realFetch;
  }
}

{
  const r = await run([text("Hello"), text(" there")]);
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
  const r = await run([text("Hello")], true);
  check("a body that breaks off ends the stream as an error", r.error !== null);
  check(
    "a body that breaks off gives no stop finish",
    !r.text.includes('"finish_reason":"stop"'),
    r.text.slice(-160)
  );
  check("the part sent before the break reached the client", r.text.includes('"content":"Hello"'));
}
process.exit(failed ? 1 : 0);
