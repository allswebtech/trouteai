// Two upstream services that came back with 1.2.0: the session-pool wrapper for web executors
// (each request gets a pooled browser fingerprint; a 429 cools the session, a 5xx retires it, a
// network error cools it and answers 502) and the volume detector behind the opt-in
// adaptiveVolumeRouting setting (off: never overrides the combo's strategy).
// In-process, a fake executor only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-services-session-pool-volume.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// ── 1. Session pool: the barrel and the web executor wrapper ──────────────────────────────
{
  const pool = await import("../../open-sse/services/sessionPool/index.ts");
  check(
    "session pool: the barrel exports the pool, its parts and the wrapper",
    typeof pool.SessionPool === "function" &&
      typeof pool.Session === "function" &&
      typeof pool.SessionFactory === "function" &&
      typeof pool.FingerprintRotator === "function" &&
      typeof pool.PoolRegistry?.getPool === "function" &&
      typeof pool.withSessionPool === "function" &&
      pool.DEFAULT_POOL_CONFIG.maxSessions > 0
  );

  type Req = Parameters<Parameters<typeof pool.withSessionPool>[0]>[0];
  const seen: Req[] = [];
  const answer = (status: number, body = "ok") => async (req: Req) => {
    seen.push(req);
    return { status, body, ok: status < 400, headers: {} };
  };
  // Warmed up as BaseExecutor.getPool() does before the first request.
  const makePool = async () => {
    const p = new pool.SessionPool("check-web", { minSessions: 1, maxSessions: 2 });
    await p.warmUp(1);
    return p;
  };

  {
    const p = await makePool();
    const run = pool.withSessionPool(answer(200, "hello"), p);
    const res = await run({ url: "https://example.invalid/x", headers: { "X-Own": "1" } });
    const sent = seen.at(-1)?.headers || {};
    const stats = p.getStats();
    check("pool: a success answers as the executor did", res.status === 200 && res.body === "hello");
    check(
      "pool: the request carries the session's User-Agent and keeps its own headers",
      typeof sent["User-Agent"] === "string" && sent["User-Agent"].length > 0 && sent["X-Own"] === "1",
      JSON.stringify(sent)
    );
    check(
      "pool: one request is counted once (success rate 100%)",
      stats.requests.total === 1 && stats.requests.success === 1 && stats.successRate === "100.0",
      JSON.stringify(stats.requests)
    );
    check(
      "pool: the session is released after the answer",
      p.getSessionDetails().every((s) => s.inflight === 0)
    );
  }
  {
    const p = await makePool();
    const res = await pool.withSessionPool(answer(429, "slow down"), p)({ url: "u" });
    const body = JSON.parse(res.body);
    check(
      "pool: a 429 keeps its status, says the pool is rate limited and cools the session",
      res.status === 429 && body.error === "pool_rate_limited" && p.cooldownCount === 1,
      res.body
    );
    const raw = await pool.withSessionPool(answer(429, "slow down"), await makePool(), {
      wrapResponse: false,
    })({ url: "u" });
    check("pool: wrapResponse false passes the 429 body through", raw.body === "slow down");
  }
  {
    const p = await makePool();
    const res = await pool.withSessionPool(answer(503, "down"), p)({ url: "u" });
    check(
      "pool: a 5xx passes through and retires the session",
      res.status === 503 && res.body === "down" && p.deadCount === 1
    );
  }
  {
    const p = await makePool();
    const res = await pool.withSessionPool(async () => {
      throw new Error("socket hang up");
    }, p)({ url: "u" });
    const body = JSON.parse(res.body);
    check(
      "pool: a network error answers 502, cools the session (not retired) and releases it",
      res.status === 502 &&
        body.error === "pool_network_error" &&
        p.cooldownCount === 1 &&
        p.deadCount === 0 &&
        p.getSessionDetails().every((s) => s.inflight === 0),
      res.body
    );
  }
  {
    const p = new pool.SessionPool("check-empty", { minSessions: 0, maxSessions: 0 });
    const started = Date.now();
    const res = await pool.withSessionPool(answer(200), p)({ url: "u" });
    const body = JSON.parse(res.body);
    check(
      "pool: no session to give answers 503 session_pool_exhausted, the pool named once",
      res.status === 503 &&
        body.error === "session_pool_exhausted" &&
        body.message.split("[SessionPool:check-empty]").length === 2 &&
        Date.now() - started >= 9_000,
      res.body
    );
  }
}

// ── 2. Volume detector ──────────────────────────────────────────────────────────────────
{
  const { detectVolumeSignals, recommendStrategyOverride } = await import(
    "../../open-sse/services/volumeDetector.ts"
  );
  const simple = detectVolumeSignals({ messages: [{ role: "user", content: "Hello" }] });
  check(
    "volume: a short single message is trivial, batch 1, no tools",
    simple.batchSize === 1 && simple.toolCount === 0 && simple.complexity === "trivial",
    JSON.stringify(simple)
  );
  const empty = detectVolumeSignals({});
  check(
    "volume: an empty body reads as one trivial request",
    empty.batchSize === 1 && empty.toolCount === 0 && empty.complexity === "trivial"
  );
  const tools = detectVolumeSignals({
    messages: [{ role: "user", content: "Deploy the app" }],
    tools: [1, 2, 3, 4].map((i) => ({ type: "function", function: { name: `t${i}` } })),
  });
  check("volume: four tools are critical", tools.toolCount === 4 && tools.complexity === "critical");
  check(
    "volume: browser words are seen",
    detectVolumeSignals({ messages: [{ role: "user", content: "take a screenshot of the page" }] })
      .hasBrowser === true
  );
  const parts = detectVolumeSignals({
    messages: [
      { role: "user", content: Array.from({ length: 20 }, (_, i) => ({ type: "text", text: `${i}` })) },
    ],
  });
  check("volume: 20 content parts are a batch of 20", parts.batchSize === 20);
  const batch = detectVolumeSignals({ input: Array(60).fill("item") });
  check("volume: an input array of 60 is a batch of 60", batch.batchSize === 60);

  const off = await recommendStrategyOverride(batch, "priority");
  check(
    "volume: with adaptiveVolumeRouting off (the default) nothing is overridden",
    off.shouldOverride === false && off.strategy === null && off.preferEconomy === false,
    JSON.stringify(off)
  );

  const { updateSettings } = await import("../../src/lib/db/settings.ts");
  await updateSettings({ adaptiveVolumeRouting: true });
  const big = await recommendStrategyOverride(batch, "priority");
  check(
    "volume: switched on, a batch of 60 goes round-robin with economy models",
    big.shouldOverride === true && big.strategy === "round-robin" && big.preferEconomy === true,
    JSON.stringify(big)
  );
  const browser = await recommendStrategyOverride(
    { ...simple, toolCount: 2, hasBrowser: true, complexity: "high", estimatedTokens: 500 },
    "round-robin"
  );
  check(
    "volume: switched on, a browser task forces premium-first priority",
    browser.shouldOverride === true && browser.strategy === "priority" && browser.forcePremium === true
  );
  const tiny = await recommendStrategyOverride(simple, "priority");
  check(
    "volume: switched on, a tiny request only prefers economy",
    tiny.shouldOverride === false && tiny.preferEconomy === true
  );
}

process.exit(failed > 0 ? 1 : 0);
