// An account that signs in with an API key alone has no token to refresh: when the provider answers
// 401 or 403, the gateway hands the error on at once. Before, it asked for a refresh three times
// (about 3 s of waiting), logged a failed refresh and counted it against the provider, so five
// refused keys blocked the token refresh of that provider's other accounts for 30 minutes. An
// account with a refresh token, and GigaChat (its access token is made from the key), still
// refresh. In-process, a replaced fetch; no network. Run from the repository root:
//   sh tests/checks/run.sh check-key-account-401.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const { getExecutor } = await import("../../open-sse/executors/index.ts");
const { getCircuitBreakerStatus } =
  await import("../../open-sse/services/tokenRefresh/circuitBreaker.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const quiet = { info() {}, warn() {}, debug() {}, error() {} };

// Every executor of these providers: refresh calls are counted and never reach a network.
const refreshCalls: Record<string, number> = {};
for (const provider of ["openai", "groq", "gigachat", "deepseek"]) {
  const executor = (await getExecutor(provider)) as { refreshCredentials: unknown };
  executor.refreshCredentials = async () => {
    refreshCalls[provider] = (refreshCalls[provider] || 0) + 1;
    return null;
  };
}

const realFetch = globalThis.fetch;
let upstreamCalls = 0;
globalThis.fetch = (async () => {
  upstreamCalls++;
  return new Response(
    JSON.stringify({
      error: { message: "Incorrect API key provided", type: "invalid_request_error" },
    }),
    { status: 401, headers: { "content-type": "application/json" } }
  );
}) as never;

async function ask(provider: string, model: string, credentials: Record<string, unknown>) {
  const at = Date.now();
  const result: any = await handleChatCore({
    body: {
      model: `${provider}/${model}`,
      stream: false,
      messages: [{ role: "user", content: "hi" }],
    },
    modelInfo: { provider, model },
    credentials: { providerSpecificData: {}, ...credentials },
    log: quiet,
  } as never);
  return { status: result?.status, ms: Date.now() - at };
}
const failuresOf = (provider: string) => getCircuitBreakerStatus()[provider]?.failures ?? 0;

try {
  // 1. A key account: the 401 goes to the client at once, no refresh, nothing counted.
  const key = "sk-" + "made-up-value";
  const a = await ask("openai", "fake-model-a", { apiKey: key });
  check("1. a key account answered 401: the client gets the 401", a.status === 401, `${a.status}`);
  check(
    "1. no token refresh is asked for a key account",
    !refreshCalls.openai,
    `${refreshCalls.openai || 0} refresh calls`
  );
  // Timed on a second request: the first one also loads the code and the database. Without the
  // mend a refused key waits 1 s and 2 s between its refresh attempts.
  const a2 = await ask("openai", "fake-model-a", { apiKey: key });
  check(
    "1. a second refused key answers without the refresh waits",
    a2.status === 401 && a2.ms < 900 && !refreshCalls.openai,
    `${a2.status} after ${a2.ms} ms, first request ${a.ms} ms`
  );
  check(
    "1. no failed refresh is counted against the provider",
    failuresOf("openai") === 0,
    `${failuresOf("openai")} failures`
  );

  // Five refused keys in a row: the provider's refresh is not blocked.
  for (let i = 0; i < 5; i++) await ask("openai", "fake-model-a", { apiKey: key });
  check(
    "1. five more refused keys: the provider's token refresh is not blocked",
    getCircuitBreakerStatus().openai?.blocked !== true && failuresOf("openai") === 0,
    JSON.stringify(getCircuitBreakerStatus().openai ?? null)
  );

  // 2. An account with a refresh token still refreshes after a 401, as before.
  const b = await ask("groq", "fake-model-b", {
    accessToken: "made-up-access",
    refreshToken: "made-up-refresh",
  });
  check(
    "2. an account with a refresh token still asks for a refresh after a 401",
    (refreshCalls.groq || 0) >= 1 && b.status === 401,
    `${refreshCalls.groq || 0} refresh calls, ${b.status}`
  );

  // 4. A key account that keeps its key as its access token too (as Kiro key accounts do): no
  // refresh. An account with an access token of its own beside a key: it still refreshes.
  const d = await ask("deepseek", "fake-model-d", { apiKey: key, accessToken: key });
  check(
    "4. a key account whose access token is the key: no refresh, the 401 at once",
    !refreshCalls.deepseek && d.status === 401 && d.ms < 900,
    `${refreshCalls.deepseek || 0} refresh calls, ${d.status} after ${d.ms} ms`
  );
  const e = await ask("groq", "fake-model-b", { apiKey: key, accessToken: "made-up-access" });
  check(
    "4. an account with an access token of its own beside a key still asks for a refresh",
    (refreshCalls.groq || 0) >= 2 && e.status === 401,
    `${refreshCalls.groq || 0} refresh calls in all, ${e.status}`
  );

  // 3. GigaChat makes its access token from the key: it still refreshes after a 401.
  const c = await ask("gigachat", "GigaChat", { apiKey: key, accessToken: "made-up-access" });
  check(
    "3. a GigaChat key account still asks for a new access token after a 401",
    (refreshCalls.gigachat || 0) >= 1,
    `${refreshCalls.gigachat || 0} refresh calls, ${c.status}`
  );
} finally {
  globalThis.fetch = realFetch;
}
check("the stand-in upstream was asked", upstreamCalls > 0, `${upstreamCalls} calls`);
process.exit(failed ? 1 : 0);
