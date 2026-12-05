// A DuckDuckGo AI Chat refusal with Retry-After (a 429) keeps that header in the answer the
// executor gives the core, so the core waits as long as DuckDuckGo asked. Fake data only; no
// network. Run from the repository root:
//   sh tests/checks/run.sh check-g8-ddg-retry-after.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { DuckDuckGoWebExecutor } = await import("../../open-sse/executors/duckduckgo-web.ts");
const { parseUpstreamError } = await import("../../open-sse/utils/error.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const executor = new DuckDuckGoWebExecutor() as unknown as {
  processResponse(response: Response, streaming: boolean): Promise<Response>;
};
const refusal = (status: number, headers: Record<string, string>) =>
  new Response(JSON.stringify({ type: "ERR_RATE_LIMIT" }), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

for (const streaming of [true, false]) {
  const how = streaming ? "streamed" : "not streamed";
  {
    const res = await executor.processResponse(refusal(429, { "Retry-After": "120" }), streaming);
    check(
      `${how}: a 429 keeps its status and its Retry-After`,
      res.status === 429 && res.headers.get("retry-after") === "120",
      `${res.status} retry-after=${res.headers.get("retry-after")}`
    );
    const parsed = (await parseUpstreamError(res, "duckduckgo-web")) as { retryAfterMs?: unknown };
    check(
      `${how}: the core reads a 120 s wait from it`,
      parsed.retryAfterMs === 120_000,
      `retryAfterMs ${String(parsed.retryAfterMs)}`
    );
  }
  {
    const res = await executor.processResponse(refusal(429, {}), streaming);
    const body = await res.json();
    check(
      `${how}: a 429 without Retry-After has none and keeps its message`,
      res.status === 429 &&
        res.headers.get("retry-after") === null &&
        body.error?.message === "DuckDuckGo AI Chat error: ERR_RATE_LIMIT",
      `${res.status} ${JSON.stringify(body)}`
    );
  }
}

if (failed) process.exitCode = 1;
