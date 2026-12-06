// Mid-stream continuation (streamRecovery.ts) after a cut that leaves an event open: the client
// already has those bytes, so the text in them counts before the continuation is asked for, the
// stitched text starts on a fresh event, and an end marker in them means no continuation at all.
// Streams that end cleanly, or have continuation off, pass through byte for byte. Fake streams
// only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-w2-stream-continue.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { createRecoverableStream } = await import("../../open-sse/services/streamRecovery.ts");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const enc = new TextEncoder();
const dec = new TextDecoder();
const delta = (content: string) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`;
const finish = 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n';
const done = "data: [DONE]\n\n";

function upstream(chunks: Array<string | Uint8Array>, end: "close" | "reset") {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (i < chunks.length) {
        const chunk = chunks[i++];
        c.enqueue(typeof chunk === "string" ? enc.encode(chunk) : chunk);
        return;
      }
      if (end === "close") c.close();
      else c.error(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
    },
  });
}

// The text a line-by-line SSE reader (the gateway's own stream pipeline) gets out of the bytes.
function clientText(raw: string): string {
  let text = "";
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("data:")) continue;
    const payload = t.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const content = JSON.parse(payload)?.choices?.[0]?.delta?.content;
      if (typeof content === "string") text += content;
    } catch {
      // a broken line is dropped, as a client does
    }
  }
  return text;
}

async function run(
  chunks: Array<string | Uint8Array>,
  end: "close" | "reset",
  answer?: (prefill: string) => string,
  // continuation requests before this one are cut too (no end marker)
  finishedFrom = 1
) {
  let t = 0;
  const prefills: string[] = [];
  const continueStream = answer
    ? async (prefill: string) => {
        prefills.push(prefill);
        const tail = prefills.length >= finishedFrom ? [finish, done] : [];
        return upstream([delta(answer(prefill)), ...tail], "close");
      }
    : undefined;
  const out = createRecoverableStream(upstream(chunks, end), async () => null, {
    finalize: () => {},
    // every clock read is a second later, so the opening window commits at the first chunk
    now: () => (t += 1000),
    continueStream,
  });
  const reader = out.getReader();
  let raw = "";
  let errored = false;
  for (;;) {
    try {
      const r = await reader.read();
      if (r.done) break;
      raw += dec.decode(r.value, { stream: true });
    } catch {
      errored = true;
      break;
    }
  }
  return { raw, errored, prefills };
}

// A model continuing from the prefill: it says only what is still missing.
const model = (prefill: string) => "Hello world!".slice(prefill.length);

{
  const r = await run(
    [delta("Hello "), 'data: {"choices":[{"index":0,"delta":{"content":"wor'],
    "reset",
    model
  );
  check(
    "a cut inside an event: the stitched text reaches the client",
    clientText(r.raw) === "Hello world!",
    JSON.stringify(clientText(r.raw))
  );
  check(
    "a cut inside an event: the prefill is what the client could read",
    r.prefills[0] === "Hello ",
    JSON.stringify(r.prefills)
  );
}
{
  const r = await run([delta("Hello "), delta("world").slice(0, -1)], "reset", model);
  check(
    "a cut after a whole line with no blank line: no text twice",
    clientText(r.raw) === "Hello world!",
    JSON.stringify(clientText(r.raw))
  );
  check(
    "a cut after a whole line: that line is in the prefill",
    r.prefills[0] === "Hello world",
    JSON.stringify(r.prefills)
  );
}
{
  const r = await run([delta("Hi"), finish.slice(0, -1)], "close", model);
  check(
    "an end marker with one newline: no continuation request",
    r.prefills.length === 0,
    JSON.stringify(r.prefills)
  );
  check(
    "an end marker with one newline: the bytes pass unchanged",
    r.raw === delta("Hi") + finish.slice(0, -1)
  );
}
{
  const input = [delta("Hello "), delta("world"), finish, done];
  const r = await run(input, "close", model);
  check(
    "a clean stream: byte for byte, no continuation",
    r.raw === input.join("") && r.prefills.length === 0 && !r.errored
  );
}
{
  const input = [delta("Hello "), 'data: {"choices":[{"index":0,"delta":{"content":"wor'];
  const r = await run(input, "reset");
  check(
    "continuation off: a cut passes through byte for byte and stays an error",
    r.raw === input.join("") && r.errored
  );
}
{
  const r = await run(
    [delta("Hello "), 'data: {"choices":[{"index":0,"delta":{"con'],
    "reset",
    model
  );
  check(
    "a cut inside an event: the stitched answer ends with the end marker",
    r.raw.endsWith(done)
  );
}
{
  // the cut falls inside the two bytes of "ö"; the first continuation is cut again
  const target = "Hello wörld!";
  const head = enc.encode('data: {"choices":[{"index":0,"delta":{"content":"wö');
  const r = await run(
    [delta("Hello "), head.slice(0, head.length - 1)],
    "reset",
    (prefill) => (prefill === "Hello " ? "wör" : target.slice(prefill.length)),
    2
  );
  check(
    "a cut inside a character, then a second cut: no text twice",
    clientText(r.raw) === target,
    JSON.stringify(clientText(r.raw))
  );
  check(
    "a second cut: its prefill holds the first stitched text",
    r.prefills[1] === "Hello wör",
    JSON.stringify(r.prefills)
  );
}
process.exit(failed > 0 ? 1 : 0);
