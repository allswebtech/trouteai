// The status a Trae request ends with when Trae refuses it (open-sse/executors/trae.ts). A
// refused token (401, 403) or a usage limit (429) on the session start, or on the events of an
// answer that is not streamed, became a 502. chatCore runs the token refresh only on a 401 or
// 403 (the executor's own refreshCredentials comment counts on that), and a combo read a usage
// limit as a broken upstream. Fake Trae answers only; no network.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-trae-upstream-status.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { TraeExecutor } = await import("../../open-sse/executors/trae.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
}

const enc = new TextEncoder();
const events =
  'event: plan_item\ndata: {"id":"p1","thought":"Hello"}\n\n' +
  'event: plan_item\ndata: {"id":"p1","thought":"Hello there"}\n\n' +
  "event: done\ndata: {}\n\n";
const realFetch = globalThis.fetch;

// The fake is set after the import, so the app's own fetch wrapper cannot keep the real one.
async function run(opts: { session?: number; events?: number; stream: boolean }) {
  globalThis.fetch = (async (url: unknown) => {
    const u = String(url);
    if (u.endsWith("/chat_sessions")) {
      const status = opts.session ?? 200;
      if (status !== 200) return new Response('{"message":"refused"}', { status });
      return new Response(
        JSON.stringify({ code: 0, data: { chat_session_id: "s1", message_id: "m1" } }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (u.includes("/events")) {
      const status = opts.events ?? 200;
      if (status !== 200) return new Response("refused", { status });
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(events));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } }
      );
    }
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
  try {
    const result = await new TraeExecutor().execute({
      model: "auto",
      body: { messages: [{ role: "user", content: "Hi" }] },
      stream: opts.stream,
      credentials: { accessToken: "shop-" + "jwt", providerSpecificData: {} },
      signal: null,
      upstreamExtraHeaders: null,
    } as never);
    return { status: result.response.status, text: await result.response.text() };
  } finally {
    globalThis.fetch = realFetch;
  }
}

{
  const r = await run({ stream: true });
  check(
    "a streamed answer keeps its text and ends with stop and [DONE] as before",
    r.status === 200 &&
      r.text.includes('"content":"Hello"') &&
      r.text.includes('"content":" there"') &&
      r.text.includes('"finish_reason":"stop"') &&
      r.text.endsWith("data: [DONE]\n\n"),
    `${r.status} ${r.text.slice(-120)}`
  );
}
{
  const r = await run({ stream: false });
  check(
    "an answer that is not streamed is unchanged",
    r.status === 200 && r.text.includes('"content":"Hello there"'),
    `${r.status} ${r.text.slice(0, 160)}`
  );
}
for (const status of [401, 403, 429]) {
  const r = await run({ session: status, stream: true });
  check(
    `a session start refused with ${status} answers ${status}`,
    r.status === status,
    `${r.status} ${r.text.slice(0, 120)}`
  );
}
{
  const r = await run({ session: 500, stream: true });
  check(
    "a session start that fails with 500 still answers 502",
    r.status === 502,
    String(r.status)
  );
}
{
  const r = await run({ events: 429, stream: false });
  check(
    "events refused with 429 in an answer that is not streamed answer 429",
    r.status === 429,
    `${r.status} ${r.text.slice(0, 120)}`
  );
}
{
  const r = await run({ events: 503, stream: false });
  check(
    "events that fail with 503 in an answer that is not streamed still answer 502",
    r.status === 502,
    String(r.status)
  );
}
process.exit(failed ? 1 : 0);
