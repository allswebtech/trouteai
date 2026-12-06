// How a Windsurf answer ends (open-sse/executors/windsurf.ts transformToSSE). A gRPC error can
// come "trailers-only": grpc-status and grpc-message in the HTTP headers and an empty body. The
// executor read only the body, so a refused key or a used-up limit ended as an empty answer with
// finish_reason "stop". A body that breaks off inside a frame also ended with "stop", so half an
// answer read as a whole one. An answer that fails stays an error (AGENTS.md). Fake Windsurf
// answers only; no network.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-windsurf-grpc-end.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { WindsurfExecutor } = await import("../../open-sse/executors/windsurf.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
}

const enc = new TextEncoder();
function varint(n: number): number[] {
  const out: number[] = [];
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n);
  return out;
}
function field(num: number, payload: Uint8Array): Uint8Array {
  return new Uint8Array([...varint((num << 3) | 2), ...varint(payload.length), ...payload]);
}
function frame(flag: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + payload.length);
  out[0] = flag;
  new DataView(out.buffer).setUint32(1, payload.length, false);
  out.set(payload, 5);
  return out;
}
const content = (text: string) => frame(0x00, field(1, field(1, enc.encode(text))));
const trailer = (text: string) => frame(0x80, enc.encode(text));

const realFetch = globalThis.fetch;
async function run(parts: Uint8Array[], headers: Record<string, string> = {}) {
  globalThis.fetch = (async () =>
    new Response(
      new ReadableStream({
        start(c) {
          for (const p of parts) c.enqueue(p);
          c.close();
        },
      }),
      { status: 200, headers: { "content-type": "application/grpc-web+proto", ...headers } }
    )) as typeof fetch;
  try {
    const executor = new WindsurfExecutor();
    const result = await executor.execute({
      model: "swe-1.6",
      body: { messages: [{ role: "user", content: "Hi" }] },
      stream: true,
      credentials: { apiKey: "shop-key" },
      signal: null,
      log: null,
    } as never);
    return { status: result.response.status, text: await result.response.text() };
  } finally {
    globalThis.fetch = realFetch;
  }
}

{
  const r = await run([content("Hello"), content(" there"), trailer("grpc-status: 0\r\n")]);
  check(
    "a whole answer keeps its text and ends with stop and [DONE] as before",
    r.text.includes('"content":"Hello"') &&
      r.text.includes('"content":" there"') &&
      r.text.includes('"finish_reason":"stop"') &&
      r.text.endsWith("data: [DONE]\n\n"),
    r.text.slice(-160)
  );
}
{
  const r = await run([
    content("Hello"),
    trailer("grpc-status: 8\r\ngrpc-message: quota%20used\r\n"),
  ]);
  check(
    "an error trailer still ends as an error as before",
    r.text.includes('"error"') &&
      r.text.includes("quota used") &&
      !r.text.includes('"finish_reason":"stop"'),
    r.text.slice(-160)
  );
}
{
  const r = await run([], { "grpc-status": "16", "grpc-message": "invalid%20api%20key" });
  check(
    "a trailers-only error in the headers ends as an error",
    r.text.includes('"error"') && r.text.includes("invalid api key"),
    r.text.slice(-200)
  );
  check(
    "a trailers-only error gives no stop finish",
    !r.text.includes('"finish_reason":"stop"'),
    r.text.slice(-200)
  );
}
{
  const r = await run([], { "grpc-status": "0" });
  check(
    "an empty answer with grpc-status 0 in the headers is not an error",
    !r.text.includes('"error"') && r.text.includes('"finish_reason":"stop"'),
    r.text.slice(-200)
  );
}
{
  const cut = content("world, and more").slice(0, 9);
  const r = await run([content("Hello"), cut]);
  check(
    "a body that ends inside a frame ends as an error",
    r.text.includes('"error"') && !r.text.includes('"finish_reason":"stop"'),
    r.text.slice(-200)
  );
  check("the part sent before the cut reached the client", r.text.includes('"content":"Hello"'));
}
process.exit(failed ? 1 : 0);
