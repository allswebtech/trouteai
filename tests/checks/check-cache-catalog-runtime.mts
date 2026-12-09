// The /v1/models answer cache and the database read caches:
// - Cooldown, backoff and error bookkeeping on a connection (rate limits, backoff resets, error
//   clears, crash-cooldown cleanup, runtime-only connection updates) keeps the cached catalog
//   answer; the connection read caches still show the new values at once.
// - A write that can change the list still drops it: an account becoming terminal (banned,
//   expired, credits exhausted) or usable again, isActive, provider data, names, priority, and
//   every non-connection write.
// - A backoff reset never sets a terminal account back to active.
// - Concurrent misses of one read cache share one load; a failed load is not kept; a load that
//   an invalidate overtook answers its callers but is not stored.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-catalog-runtime.mts
process.on("warning", () => {});
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

const readCache = await import("../../src/lib/db/readCache.ts");
const providers = await import("../../src/lib/db/providers.ts");
const rateLimit = await import("../../src/lib/db/providers/rateLimit.ts");
const catalogCache = await import("../../src/app/api/v1/models/catalogCache.ts");
const { getDbInstance } = await import("../../src/lib/db/core.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

// ── The rule itself ──
const rs = readCache.isConnectionRuntimeStateUpdate;
check("empty update is not runtime state", rs({}) === false);
check("cooldown fields are runtime state", rs({ rateLimitedUntil: 1, backoffLevel: 2 }) === true);
check(
  "error fields are runtime state",
  rs({ lastError: "x", lastErrorAt: "t", lastErrorType: "y", lastErrorSource: "z", errorCode: 1 })
);
check("isActive is not", rs({ isActive: false }) === false);
check("runtime field plus priority is not", rs({ backoffLevel: 1, priority: 2 }) === false);
check("providerSpecificData is not", rs({ providerSpecificData: {} }) === false);
check(
  "testStatus without the previous status is not (fail closed)",
  rs({ testStatus: "active" }) === false
);
check(
  "active -> unavailable is",
  rs({ testStatus: "unavailable" }, { testStatus: "active" }) === true
);
check(
  "active -> expired is not",
  rs({ testStatus: "expired" }, { testStatus: "active" }) === false
);
check(
  "credits_exhausted -> active is not",
  rs({ testStatus: "active" }, { testStatus: "credits_exhausted" }) === false
);
check(
  "terminal status in other case and spaces is still terminal",
  rs({ testStatus: " BANNED " }, { testStatus: "active" }) === false
);
check("banned -> expired stays terminal", rs({ testStatus: "expired" }, { testStatus: "banned" }));
check(
  "an inherited key name does not pass",
  rs(Object.create({ testStatus: "x" }) as Record<string, unknown>) === false
);

// ── Writes through the real database ──
const v = () => readCache.getModelCatalogCacheVersion();
const conn = (await providers.createProviderConnection({
  provider: "openai",
  authType: "apikey",
  name: "rt-one",
  apiKey: "sk-test-rt-one",
  isActive: true,
})) as { id: string };
const id = conn.id;
const byId = async () =>
  (await readCache.getCachedProviderConnectionById(id)) as Record<string, unknown>;
const writes =
  (label: string, run: () => Promise<unknown> | unknown, bumps: boolean) => async () => {
    const before = v();
    await run();
    const moved = v() !== before;
    check(
      `${label} ${bumps ? "drops" : "keeps"} the catalog answer`,
      moved === bumps,
      `${before}->${v()}`
    );
  };

await byId(); // warm the by-id cache
await writes(
  "rate limit + backoff update",
  () => providers.updateProviderConnection(id, { rateLimitedUntil: "2999-01-01", backoffLevel: 3 }),
  false
)();
check("connection read cache shows the new backoff", (await byId()).backoffLevel === 3);
await writes(
  "error fields + active->unavailable",
  () =>
    providers.updateProviderConnection(id, {
      testStatus: "unavailable",
      lastError: "429",
      lastErrorType: "rate_limit",
    }),
  false
)();
check("read cache shows unavailable", (await byId()).testStatus === "unavailable");
await writes(
  "unavailable -> expired",
  () => providers.updateProviderConnection(id, { testStatus: "expired" }),
  true
)();

// A backoff reset on a terminal account changes nothing.
await providers.updateProviderConnection(id, { backoffLevel: 4 });
await writes("backoff reset", () => providers.resetConnectionBackoff(id), false)();
const afterReset = await byId();
check(
  "backoff reset leaves a terminal account terminal",
  afterReset.testStatus === "expired" && afterReset.backoffLevel === 4,
  `${afterReset.testStatus}/${afterReset.backoffLevel}`
);

await writes(
  "expired -> active",
  () => providers.updateProviderConnection(id, { testStatus: "active" }),
  true
)();
await providers.updateProviderConnection(id, { backoffLevel: 5, lastError: "x" });
await writes(
  "backoff reset on a usable account",
  () => providers.resetConnectionBackoff(id),
  false
)();
const reset = await byId();
check(
  "backoff reset clears a usable account",
  reset.backoffLevel === 0 && reset.testStatus === "active" && !reset.lastError,
  `${reset.testStatus}/${reset.backoffLevel}`
);

await writes(
  "setConnectionRateLimitUntil",
  () => rateLimit.setConnectionRateLimitUntil(id, Date.now() + 60_000),
  false
)();
check("read cache shows the rate limit", Boolean((await byId()).rateLimitedUntil));

// CAS clear: from a usable status it keeps the answer, from a terminal one it drops it.
const snapshot = () => {
  const row = getDbInstance()
    .prepare(
      "SELECT test_status, last_error_at, rate_limited_until FROM provider_connections WHERE id = ?"
    )
    .get(id) as Record<string, string | null>;
  return {
    testStatus: row.test_status,
    lastErrorAt: row.last_error_at,
    rateLimitedUntil: row.rate_limited_until,
  };
};
await providers.updateProviderConnection(id, { testStatus: "unavailable", lastErrorAt: "t1" });
await writes(
  "CAS error clear from unavailable",
  async () =>
    check("CAS clear applied", await providers.clearConnectionErrorIfUnchanged(id, snapshot())),
  false
)();
await providers.updateProviderConnection(id, { testStatus: "banned", lastErrorAt: "t2" });
await writes(
  "CAS error clear from banned",
  () => providers.clearConnectionErrorIfUnchanged(id, snapshot()),
  true
)();
const stale = snapshot();
await providers.updateProviderConnection(id, { lastErrorAt: "t3" });
await writes(
  "CAS clear that misses",
  async () =>
    check("CAS miss is not applied", !(await providers.clearConnectionErrorIfUnchanged(id, stale))),
  false
)();

// Crash cleanup touches only usable accounts.
await providers.updateProviderConnection(id, {
  testStatus: "unavailable",
  rateLimitedUntil: String(Date.now() + 3_600_000),
  lastErrorType: "rate_limit",
});
await writes("crash-cooldown cleanup", () => rateLimit.clearStaleCrashCooldowns(), false)();
check("crash cleanup cleared the cooldown", (await byId()).rateLimitedUntil == null);

// Structural writes still drop the answer.
await writes("isActive", () => providers.updateProviderConnection(id, { isActive: false }), true)();
await writes("name", () => providers.updateProviderConnection(id, { name: "renamed" }), true)();
await writes(
  "providerSpecificData",
  () => providers.updateProviderConnection(id, { providerSpecificData: { excludedModels: ["a"] } }),
  true
)();
await writes(
  "runtime field with priority",
  () => providers.updateProviderConnection(id, { backoffLevel: 1, priority: 3 }),
  true
)();
await writes("settings write", () => readCache.invalidateDbCache("settings"), true)();
await writes("full invalidate", () => readCache.invalidateDbCache(), true)();
await writes(
  "explicit skip with no scope",
  () => readCache.invalidateDbCache(undefined, undefined, { skipModelCatalog: true }),
  false
)();

// End to end: a cooldown write between two catalog reads does not rebuild the answer.
let builds = 0;
const build = async () => {
  builds++;
  return {
    body: '{"data":[]}',
    headers: { "content-type": "application/json" },
    status: 200,
    cacheTTL: 60_000,
  };
};
const ask = () =>
  catalogCache.resolveCachedCatalogResponse(
    new Request("http://localhost/v1/models"),
    { corsHeaders: {}, diagnosticHeaders: {} },
    build,
    "rt"
  );
catalogCache.__resetCatalogBuilderRunsForTest();
await ask();
builds = 0;
rateLimit.setConnectionRateLimitUntil(id, Date.now() + 1000);
await providers.resetConnectionBackoff(id);
await ask();
check("catalog not rebuilt after cooldown writes", builds === 0, `builds=${builds}`);
await providers.updateProviderConnection(id, { isActive: true });
await ask();
check("catalog rebuilt after an isActive edit", builds === 1, `builds=${builds}`);

// ── Shared in-flight loads ──
const cache = new readCache.TTLCache<number>(60_000);
let loads = 0;
let release: (n: number) => void = () => {};
const slow = () =>
  new Promise<number>((resolve) => {
    loads++;
    release = resolve;
  });
const many = Array.from({ length: 25 }, () => cache.load("k", slow));
await new Promise((r) => setImmediate(r));
release(7);
const got = await Promise.all(many);
check(
  "25 concurrent misses run one load",
  loads === 1 && got.every((n) => n === 7),
  `loads=${loads}`
);
loads = 0;
check("the value is then cached", (await cache.load("k", slow)) === 7 && loads === 0);

const failing = new readCache.TTLCache<number>(60_000);
let tries = 0;
const bad = async () => {
  tries++;
  throw new Error("boom");
};
const results = await Promise.allSettled([failing.load("k", bad), failing.load("k", bad)]);
check(
  "a failed load rejects every waiter once",
  tries === 1 && results.every((r) => r.status === "rejected")
);
check("a failed load is not kept", (await failing.load("k", async () => 3)) === 3);
const syncThrow = new readCache.TTLCache<number>(60_000);
const syncResult = await syncThrow
  .load("k", (() => {
    throw new Error("sync");
  }) as unknown as () => Promise<number>)
  .then(
    () => "resolved",
    () => "rejected"
  );
check("a loader that throws at once becomes a rejection", syncResult === "rejected");

const raced = new readCache.TTLCache<string>(60_000);
let finish: (s: string) => void = () => {};
const first = raced.load("k", () => new Promise<string>((r) => (finish = r)));
await new Promise((r) => setImmediate(r));
raced.invalidate();
const second = raced.load("k", async () => "new");
finish("old");
check("callers of an overtaken load still get its value", (await first) === "old");
check("the newer load is not mixed up with it", (await second) === "new");
check("the overtaken value is not stored", raced.get("k") === "new");

readCache.invalidateDbCache("settings");
const settingsMany = await Promise.all(
  Array.from({ length: 20 }, () => readCache.getCachedSettings())
);
check(
  "concurrent settings misses share one read (one object)",
  settingsMany.every((s) => s === settingsMany[0])
);
readCache.invalidateDbCache("pricing");
const pricingMany = await Promise.all(
  Array.from({ length: 20 }, () => readCache.getCachedPricing())
);
check(
  "concurrent pricing misses share one read (one object)",
  pricingMany.every((p) => p === pricingMany[0])
);

// Cost of the rule on a hot path: it runs once per connection write.
const t0 = performance.now();
for (let i = 0; i < 200_000; i++) rs({ backoffLevel: i, lastError: "x" });
const perCall = ((performance.now() - t0) * 1e6) / 200_000;
check("the runtime-state rule is cheap", perCall < 5_000, `${perCall.toFixed(0)} ns per call`);

if (failed === 0) process.stdout.write("PASS  all catalog runtime-state checks\n");
process.exit(failed ? 1 : 0);
