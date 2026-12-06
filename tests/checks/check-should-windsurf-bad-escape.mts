// Windsurf (open-sse/executors/windsurf.ts): grpc-message is percent-encoded, and the executor ran
// decodeURIComponent on it. A malformed escape ("%ZZ") threw, so the error answer was lost. A bad
// escape now keeps the raw text. Fake Windsurf answers only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-should-windsurf-bad-escape.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { WindsurfExecutor } = await import("../../open-sse/executors/windsurf.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
}

const enc = new TextEncoder();
function frame(flag: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + payload.length);
  out[0] = flag;
  new DataView(out.buffer).setUint32(1, payload.length, false);
  out.set(payload, 5);
  return out;
}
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
    const result = await new WindsurfExecutor().execute({
      model: "swe-1.6",
      body: { messages: [{ role: "user", content: "Hi" }] },
      stream: true,
      credentials: { apiKey: "shop-key" },
      signal: null,
      log: null,
    } as never);
    return await result.response.text().catch((e: unknown) => `READ FAILED ${String(e)}`);
  } catch (e) {
    return `THREW ${String(e)}`;
  } finally {
    globalThis.fetch = realFetch;
  }
}

{
  const t = await run([frame(0x80, enc.encode("grpc-status: 13\r\ngrpc-message: bad%ZZescape\r\n"))]);
  check("a trailer with a bad escape ends as an error", t.includes('"error"'), t.slice(-200));
  check("the error keeps the raw message text", t.includes("bad%ZZescape"), t.slice(-200));
}
{
  const t = await run([], { "grpc-status": "16", "grpc-message": "key%E0%A4refused" });
  check("a header message with a bad escape ends as an error", t.includes('"error"'), t.slice(-200));
  check("the header error keeps the raw message text", t.includes("key%E0%A4refused"), t.slice(-200));
}
{
  const t = await run([frame(0x80, enc.encode("grpc-status: 8\r\ngrpc-message: quota%20used\r\n"))]);
  check("a well-formed escape is still decoded", t.includes("quota used"), t.slice(-200));
}
process.exit(failed ? 1 : 0);
