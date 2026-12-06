// parseUpstreamError (open-sse/utils/error.ts) reads how long a 429 asks to wait from its
// Retry-After header. For Antigravity it then read the wait from the message ("reset after
// 2h7m23s") and put that in place of the header's value even when the message named none, so a
// 429 whose wait was only in the header got no wait at all and the account cooled down for the
// short default instead. A reset time in the message still wins over the header, as before.
// Fake answers only; no server, no network. Run from the repository root:
//   sh tests/checks/run.sh check-w2-antigravity-retry-header.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { parseUpstreamError } = await import("../../open-sse/utils/error.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const answer = (message: string, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ error: { code: 429, message, status: "RESOURCE_EXHAUSTED" } }), {
    status: 429,
    headers: { "Content-Type": "application/json", ...headers },
  });

{
  const r = await parseUpstreamError(
    answer("Resource has been exhausted (e.g. check quota).", { "Retry-After": "3600" }),
    "antigravity"
  );
  check(
    "Antigravity 429, Retry-After 3600, no reset time in the message: waits 3600 s",
    r.retryAfterMs === 3_600_000,
    `retryAfterMs ${r.retryAfterMs}`
  );
}
{
  const r = await parseUpstreamError(
    answer("Resource has been exhausted (e.g. check quota).", { "Retry-After": "3600" }),
    "gemini"
  );
  check(
    "another provider, the same answer: waits 3600 s, as before",
    r.retryAfterMs === 3_600_000,
    `retryAfterMs ${r.retryAfterMs}`
  );
}
{
  const r = await parseUpstreamError(
    answer("You have exhausted your capacity. Your quota will reset after 2h7m23s.", {
      "Retry-After": "60",
    }),
    "antigravity"
  );
  check(
    "Antigravity reset time in the message still wins over the header",
    r.retryAfterMs === (2 * 3600 + 7 * 60 + 23) * 1000,
    `retryAfterMs ${r.retryAfterMs}`
  );
}
{
  const r = await parseUpstreamError(answer("Your quota will reset after 45s."), "antigravity");
  check(
    "Antigravity reset time in the message, no header: waits 45 s, as before",
    r.retryAfterMs === 45_000,
    `retryAfterMs ${r.retryAfterMs}`
  );
}
{
  const r = await parseUpstreamError(answer("Resource has been exhausted."), "antigravity");
  check(
    "Antigravity 429 with no wait anywhere: no wait, as before",
    r.retryAfterMs === null,
    `retryAfterMs ${r.retryAfterMs}`
  );
}

if (failed) process.exitCode = 1;
