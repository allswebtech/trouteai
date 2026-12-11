// The DuckDuckGo executor (open-sse/executors/duckduckgo-web.ts) has one circuit breaker for every
// user: after five DuckDuckGo failures in a row (429, 5xx, network errors) it answers 503 to all
// requests for 30 s. Its catch counted a client that left (the request signal aborted while the
// chat request ran) as such a failure, so five cancelled requests closed DuckDuckGo for everyone.
// Fake fetch only, set after the imports; no network. Run from the repository root:
//   sh tests/checks/run.sh check-w2-ddg-cancel-breaker.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
delete process.env.WEB_COOKIE_USE_BROWSER;
delete process.env.TROUTEAI_BROWSER_POOL;
// Without the browser pool the executor refuses (503) unless the in-process solver is turned on;
// this check is about the in-process path, so it turns it on (the last case runs without it).
process.env.TROUTEAI_DDG_UNSAFE_NODE_SOLVER = "1";
const ddg = await import("../../open-sse/executors/duckduckgo-web.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

let chatMode: "wait-for-abort" | "network-error" = "wait-for-abort";
let onChat: (() => void) | null = null;
let requests = 0;
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  requests++;
  const url = String(input instanceof Request ? input.url : input);
  if (url === ddg.STATUS_URL) {
    return new Response("", { status: 200, headers: { "x-vqd-4": "shop-vqd" } });
  }
  if (url === ddg.CHAT_URL) {
    if (chatMode === "network-error") throw new TypeError("fetch failed");
    const signal = init?.signal;
    return await new Promise<Response>((_, reject) => {
      if (!signal) return reject(new Error("no signal"));
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      onChat?.();
    });
  }
  throw new Error(`unexpected request in the check: ${url}`);
}) as typeof fetch;

const executor = new ddg.DuckDuckGoWebExecutor();
// No session pool, and the warm-up and seed requests counted as done: only the chat request runs.
Object.assign(executor as unknown as Record<string, unknown>, {
  poolConfig: null,
  warmed: true,
  seeded: true,
});
const ask = (signal: AbortSignal) =>
  executor.execute({
    model: "gpt-5.4-mini",
    body: { messages: [{ role: "user", content: "Hi" }] },
    stream: true,
    signal,
    credentials: {},
  } as never) as Promise<Response>;
const cancelOnce = () => {
  const client = new AbortController();
  onChat = () => setTimeout(() => client.abort(), 5);
  return ask(client.signal);
};

{
  ddg.__setDdgCircuitBreakerStateForTests(0, 0);
  const res = await cancelOnce();
  const state = ddg.__getDdgCircuitBreakerStateForTests();
  check("a cancelled request answers 499 as before", res.status === 499, String(res.status));
  check(
    "a client that leaves counts no DuckDuckGo failure",
    state.failures === 0,
    `failures ${state.failures}`
  );
}
{
  ddg.__setDdgCircuitBreakerStateForTests(0, 0);
  for (let i = 0; i < 5; i++) await cancelOnce();
  const state = ddg.__getDdgCircuitBreakerStateForTests();
  check(
    "five cancelled requests in a row leave DuckDuckGo open for other users",
    !ddg.cbIsOpen(),
    `failures ${state.failures}, opened ${state.openedAt !== 0}`
  );
}
{
  ddg.__setDdgCircuitBreakerStateForTests(0, 0);
  chatMode = "network-error";
  const res = await ask(new AbortController().signal);
  const state = ddg.__getDdgCircuitBreakerStateForTests();
  check(
    "a chat request that fails on the network still counts one failure, answer 500",
    state.failures === 1 && res.status === 500,
    `failures ${state.failures}, status ${res.status}`
  );
}

// Neither the browser pool nor the switch: a plain error that names both settings, before any
// request to DuckDuckGo and without counting a DuckDuckGo failure. The provider's dashboard card
// says the same.
{
  ddg.__setDdgCircuitBreakerStateForTests(0, 0);
  delete process.env.TROUTEAI_DDG_UNSAFE_NODE_SOLVER;
  requests = 0;
  const res = await ask(new AbortController().signal);
  const body = await res.text();
  const state = ddg.__getDdgCircuitBreakerStateForTests();
  check(
    "with no setting DuckDuckGo answers an error naming what to switch on, before any request",
    res.status === 503 &&
      requests === 0 &&
      state.failures === 0 &&
      body.includes("TROUTEAI_BROWSER_POOL=on") &&
      body.includes("TROUTEAI_DDG_UNSAFE_NODE_SOLVER=1"),
    `status ${res.status}, requests ${requests}, failures ${state.failures}, body ${body.slice(0, 300)}`
  );
  const { resolveNoAuthBannerDescription } = await import(
    "../../src/shared/components/NoAuthProviderCard.tsx"
  );
  const card = resolveNoAuthBannerDescription("duckduckgo-web", "No account needed.");
  check(
    "the DuckDuckGo dashboard card names the same two settings",
    card.startsWith("No account needed. ") &&
      card.includes("TROUTEAI_BROWSER_POOL=on") &&
      card.includes("TROUTEAI_DDG_UNSAFE_NODE_SOLVER=1"),
    card
  );
  process.env.TROUTEAI_DDG_UNSAFE_NODE_SOLVER = "1";
}

ddg.__setDdgCircuitBreakerStateForTests(0, 0);
process.exit(failed > 0 ? 1 : 0);
