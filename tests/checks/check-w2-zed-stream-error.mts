// A Zed hosted answer that fails inside the stream (open-sse/executors/zed-hosted.ts
// wrapZedCompletionStream). Zed sent a "failed" status after part of the answer; the executor
// put "[Zed error] ..." into the answer text with finish_reason "stop" and then [DONE], so a
// coding agent took half an answer as a whole one. An answer that fails inside a stream stays
// an error (AGENTS.md). Fake Zed answers only; no network.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-zed-stream-error.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { __test__ } = await import("../../open-sse/executors/zed-hosted.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
}

const enc = new TextEncoder();
const chunk = (content: string, finish: string | null = null) =>
  JSON.stringify({
    event: {
      id: "chatcmpl-shop",
      object: "chat.completion.chunk",
      created: 1,
      model: "grok-shop",
      choices: [{ index: 0, delta: content ? { content } : {}, finish_reason: finish }],
    },
  }) + "\n";

async function run(lines: string[]) {
  const upstream = new Response(
    new ReadableStream({
      start(c) {
        for (const l of lines) c.enqueue(enc.encode(l));
        c.close();
      },
    }),
    { status: 200 }
  );
  const wrapped = __test__.wrapZedCompletionStream(upstream, "XAi", "grok-shop");
  const reader = wrapped.body!.getReader();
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
}

{
  const r = await run([chunk("Hello"), chunk(" there", "stop"), '{"status":"stream_ended"}\n']);
  check(
    "a whole answer keeps its text and ends with [DONE] as before",
    !r.error &&
      r.text.includes('"content":"Hello"') &&
      r.text.includes('"content":" there"') &&
      r.text.endsWith("data: [DONE]\n\n"),
    r.error ? String(r.error) : r.text.slice(-120)
  );
}
{
  const r = await run([chunk("Hello"), '{"status":{"failed":{"message":"quota used"}}}\n']);
  check("a failed status after part of the answer ends the stream as an error", r.error !== null);
  check(
    "a failed status gives no stop finish",
    !r.text.includes('"finish_reason":"stop"'),
    r.text.slice(-160)
  );
  check("the error text is not put into the answer", !r.text.includes("[Zed error]"));
  check(
    "the error keeps the upstream reason",
    String(r.error).includes("quota used"),
    String(r.error)
  );
  check(
    "the part sent before the failure reached the client",
    r.text.includes('"content":"Hello"')
  );
}
process.exit(failed ? 1 : 0);
