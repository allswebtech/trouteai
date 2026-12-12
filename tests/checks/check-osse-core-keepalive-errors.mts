// When an answer fails after the early keepalive has committed the response to 200
// (open-sse/utils/earlyStreamKeepalive.ts), the error goes in-band in the client's own format:
// an Anthropic client gets the Anthropic error event with the retry hint as `retry_after`, a
// Responses client (Codex) a `response.failed` event whose `response.error` carries the code
// (context_length_exceeded makes Codex compact), and a Chat client a plain `data:` error line.
// Fake handlers only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-osse-core-keepalive-errors.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { withEarlyStreamKeepalive, OPENAI_RESPONSES_ERROR_FRAME, OPENAI_CHAT_ERROR_FRAME } =
  await import("../../open-sse/utils/earlyStreamKeepalive.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const slowJson = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Promise<Response>((resolve) =>
    setTimeout(
      () =>
        resolve(
          new Response(typeof body === "string" ? body : JSON.stringify(body), {
            status,
            headers: { "Content-Type": "application/json", ...headers },
          })
        ),
      60
    )
  );
const run = async (handler: Promise<Response>, errorFrame?: Uint8Array) => {
  const res = await withEarlyStreamKeepalive(handler, { thresholdMs: 10, intervalMs: 20, errorFrame });
  return { status: res.status, text: await res.text() };
};
const dataOf = (text: string, event?: string) => {
  const blocks = text.split("\n\n").filter((b) => b.includes("data:"));
  const block = event ? blocks.find((b) => b.includes(`event: ${event}`)) : blocks[blocks.length - 1];
  const line = block?.split("\n").find((l) => l.startsWith("data: "));
  try {
    return line ? JSON.parse(line.slice(6)) : null;
  } catch {
    return null;
  }
};

const rateLimit = { error: { type: "rate_limit_error", message: "Rate limited" } };

// Anthropic route (the default error frame is the named `event: error`).
{
  const { status, text } = await run(slowJson(429, rateLimit, { "Retry-After": "30" }));
  const data = dataOf(text, "error");
  check(
    "Anthropic: the error event in Anthropic's shape, Retry-After as retry_after",
    status === 200 &&
      data?.type === "error" &&
      data?.error?.type === "rate_limit_error" &&
      data?.error?.retry_after === 30,
    text.slice(-300)
  );
}
{
  const { text } = await run(
    slowJson(429, rateLimit, { "x-trouteai-retry-after-seconds": "12" })
  );
  check(
    "Anthropic: the gateway's own retry header counts too",
    dataOf(text, "error")?.error?.retry_after === 12,
    text.slice(-300)
  );
}
{
  const { text } = await run(slowJson(500, { error: { type: "api_error", message: "x", retry_after: 5 } }, { "Retry-After": "30" }));
  check(
    "Anthropic: a retry_after the body already has stays",
    dataOf(text, "error")?.error?.retry_after === 5,
    text.slice(-300)
  );
}
{
  const { text } = await run(slowJson(502, "upstream exploded"));
  check(
    "Anthropic: a body that is not JSON goes as it is, still one error event",
    text.includes("event: error\ndata: upstream exploded\n\n"),
    text.slice(-200)
  );
}

// Responses route.
{
  const { status, text } = await run(
    slowJson(400, {
      error: { type: "invalid_request_error", code: "context_length_exceeded", message: "prompt is too long" },
    }),
    OPENAI_RESPONSES_ERROR_FRAME
  );
  const data = dataOf(text);
  check(
    "Responses: a context overflow is response.failed with the code in response.error",
    status === 200 &&
      data?.type === "response.failed" &&
      data?.response?.status === "failed" &&
      data?.response?.error?.code === "context_length_exceeded" &&
      data?.response?.error?.message === "prompt is too long" &&
      typeof data?.response?.id === "string",
    text.slice(-400)
  );
}
{
  const { text } = await run(slowJson(429, rateLimit, { "Retry-After": "7" }), OPENAI_RESPONSES_ERROR_FRAME);
  const data = dataOf(text);
  check(
    "Responses: a rate limit is response.failed too, with status and retry hint",
    data?.type === "response.failed" &&
      data?.response?.error?.status_code === 429 &&
      data?.response?.error?.retry_after_seconds === 7,
    text.slice(-400)
  );
}
{
  const { text } = await run(slowJson(500, "not json"), OPENAI_RESPONSES_ERROR_FRAME);
  const data = dataOf(text);
  check(
    "Responses: a body that is not JSON still gives response.failed with a message",
    data?.type === "response.failed" &&
      data?.response?.error?.code === "server_error" &&
      data?.response?.error?.message === "not json",
    text.slice(-300)
  );
}

// Chat route: a plain data line with the body.
{
  const { text } = await run(slowJson(429, rateLimit), OPENAI_CHAT_ERROR_FRAME);
  check(
    "Chat: a plain data line with the error body, no event name",
    !text.includes("event: error") && dataOf(text)?.error?.message === "Rate limited",
    text.slice(-300)
  );
}

if (failed) process.exitCode = 1;
