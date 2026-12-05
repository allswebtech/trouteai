// The pause of an account after a 429 (open-sse/services/rateLimitManager.ts, applyCooldown).
// Node runs a timer longer than 2^31-1 ms (about 24.8 days) after 1 ms, so a retry-after of
// 30 days must not end the pause at once. A short pause is still waited out and the request
// sent. Run from the repository root:
//   sh tests/checks/run.sh check-g7-long-pause.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
process.removeAllListeners("warning");
process.on("warning", () => {});

const rl = await import("../../open-sse/services/rateLimitManager.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
// The limiter's own timers are unref'd: keep the process alive while a pause is waited out.
const keepAlive = setInterval(() => {}, 1000);
const newId = () => `check-conn-${Math.random().toString(36).slice(2, 10)}`;

async function send(id: string): Promise<string> {
  try {
    return String(await rl.withRateLimit("openai", id, null, async () => "sent"));
  } catch (error) {
    return String((error as { code?: string }).code ?? (error as Error).message);
  }
}

{
  const id = newId();
  rl.enableRateLimitProtection(id);
  rl.updateFromHeaders("openai", id, new Headers({ "retry-after": String(30 * 24 * 3600) }), 429);
  await wait(50);
  const got = await send(id);
  check(
    "a 30-day retry-after: the account is still paused 50 ms later",
    got === "RATE_LIMIT_COOLDOWN",
    got
  );
}

{
  const id = newId();
  rl.enableRateLimitProtection(id);
  rl.updateFromHeaders("openai", id, new Headers({ "retry-after": "1" }), 429);
  const started = Date.now();
  const got = await send(id);
  const waited = Date.now() - started;
  check(
    "a 1 s retry-after: waited out, then sent",
    got === "sent" && waited >= 800,
    `${got}, ${waited} ms`
  );
}

clearInterval(keepAlive);
await rl.__resetRateLimitManagerForTests();
process.exit(failed > 0 ? 1 : 0);
