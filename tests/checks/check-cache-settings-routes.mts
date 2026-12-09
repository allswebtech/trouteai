// Cache settings and list routes:
// - PUT /api/settings/cache-config stores alwaysPreserveClientCache where the runtime reads it (the
//   flat settings), the memoised cache-control mode follows at once, and GET reports that value;
//   idempotencyWindowMs keeps working the same way; an empty PUT changes nothing.
// - Integer query parameters (page, limit, offset) of the cache entries, request-detail logs and
//   proxy list routes answer 400 for a value that is not an integer, instead of a 500 or a NaN page;
//   absent values keep their defaults and out-of-range ones are clamped as before.
// - The model catalog and embedding combos read the user database settings only (no database
//   statistics or integrity scan on a request).
// - Deleting provider connections (one, several, all of a provider) also drops their cached quota
//   entries, so the quota view no longer shows deleted connections.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-settings-routes.mts
import fs from "node:fs";

process.on("warning", () => {});
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

const { updateSettings, getSettings } = await import("../../src/lib/db/settings.ts");
const cacheConfig = await import("../../src/app/api/settings/cache-config/route.ts");
const { getCacheControlSettings } = await import("../../src/lib/cacheControlSettings.ts");
const entries = await import("../../src/app/api/cache/entries/route.ts");
const logsDetail = await import("../../src/app/api/logs/detail/route.ts");
const proxies = await import("../../src/app/api/v1/management/proxies/route.ts");
const assignments = await import("../../src/app/api/v1/management/proxies/assignments/route.ts");
const providers = await import("../../src/lib/db/providers.ts");
const limits = await import("../../src/lib/db/providerLimits.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

await updateSettings({ requireLogin: false });
const req = (path: string, init: RequestInit = {}) =>
  new Request(`http://127.0.0.1${path}`, init) as never;
const put = (body: unknown) =>
  cacheConfig.PUT(
    req("/api/settings/cache-config", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );

// ── alwaysPreserveClientCache ──
{
  check("the cache-control mode starts at auto", (await getCacheControlSettings()) === "auto");
  const res = await put({ alwaysPreserveClientCache: "always" });
  check("PUT answers ok", res.status === 200, String(res.status));
  check(
    "the flat setting holds the new mode",
    (await getSettings()).alwaysPreserveClientCache === "always"
  );
  check("the runtime mode follows at once", (await getCacheControlSettings()) === "always");
  const got = (await (await cacheConfig.GET(req("/api/settings/cache-config"))).json()) as Record<
    string,
    unknown
  >;
  check("GET reports the mode the runtime uses", got.alwaysPreserveClientCache === "always");
  await put({ idempotencyWindowMs: 1234 });
  const got2 = (await (await cacheConfig.GET(req("/api/settings/cache-config"))).json()) as Record<
    string,
    unknown
  >;
  check(
    "idempotencyWindowMs still goes to the flat settings",
    (await getSettings()).idempotencyWindowMs === 1234 && got2.idempotencyWindowMs === 1234
  );
  check("the mode is untouched by another field", got2.alwaysPreserveClientCache === "always");
  const empty = await put({});
  check("an empty PUT answers ok", empty.status === 200);
  const bad = await put({ alwaysPreserveClientCache: "sometimes" });
  check("an unknown mode is refused", bad.status === 400, String(bad.status));
  await put({ semanticCacheTTL: 60_000 });
  const got3 = (await (await cacheConfig.GET(req("/api/settings/cache-config"))).json()) as Record<
    string,
    unknown
  >;
  check("cache section fields still save", got3.semanticCacheTTL === 60_000);
}

// ── Integer query parameters ──
{
  const status = async (p: Promise<Response>) => (await p).status;
  for (const [label, run] of [
    ["cache entries page=abc", () => entries.GET(req("/api/cache/entries?page=abc"))],
    ["cache entries limit=1.5", () => entries.GET(req("/api/cache/entries?limit=1.5"))],
    ["logs detail limit=abc", () => logsDetail.GET(req("/api/logs/detail?limit=abc"))],
    ["logs detail offset=1e3", () => logsDetail.GET(req("/api/logs/detail?offset=1e3"))],
    ["proxies limit=x", () => proxies.GET(req("/api/v1/management/proxies?limit=x"))],
    [
      "proxy assignments offset=99999999999999999999",
      () =>
        assignments.GET(req("/api/v1/management/proxies/assignments?offset=99999999999999999999")),
    ],
  ] as const) {
    const s = await status(run());
    check(`${label} answers 400`, s === 400, String(s));
  }
  const ok = await entries.GET(req("/api/cache/entries?page=0&limit=500"));
  const okBody = (await ok.json()) as { pagination?: { page: number; limit: number } };
  check(
    "cache entries clamp page and limit as before",
    ok.status === 200 && okBody.pagination?.page === 1 && okBody.pagination?.limit === 100
  );
  const dflt = (await (await entries.GET(req("/api/cache/entries"))).json()) as {
    pagination?: { page: number; limit: number };
  };
  check(
    "absent values keep the defaults",
    dflt.pagination?.page === 1 && dflt.pagination?.limit === 20
  );
  const logs = await logsDetail.GET(req("/api/logs/detail?limit=-4&offset=-2"));
  check("logs detail clamps a negative limit and offset", logs.status === 200, String(logs.status));
  const px = await proxies.GET(req("/api/v1/management/proxies?limit=0&offset=-1"));
  const pxBody = (await px.json()) as { page?: { limit: number; offset: number } };
  check(
    "proxies clamp limit and offset as before",
    px.status === 200 && pxBody.page?.limit === 1 && pxBody.page?.offset === 0,
    JSON.stringify(pxBody.page)
  );
  const as = await assignments.GET(req("/api/v1/management/proxies/assignments?limit=-3"));
  check("assignments answer for a negative limit", as.status === 200, String(as.status));
}

// ── Inference paths read the user settings only ──
{
  const src = (p: string) => fs.readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
  for (const p of ["src/app/api/v1/models/catalog.ts", "src/lib/embeddings/service.ts"]) {
    check(`${p} does not run the full settings view`, !/getDatabaseSettings\(/.test(src(p)));
  }
  const { getDatabaseSettings, getUserDatabaseSettings } =
    await import("../../src/lib/db/databaseSettings.ts");
  check(
    "the user settings carry the same catalog TTL",
    getUserDatabaseSettings().cache?.modelCatalogCacheTtlMs ===
      getDatabaseSettings().cache?.modelCatalogCacheTtlMs
  );
}

// ── Deleted connections drop their cached quota ──
{
  const entry = {
    quotas: { daily: { used: 1 } },
    plan: null,
    message: null,
    fetchedAt: new Date().toISOString(),
  };
  const mk = async (provider: string, name: string) =>
    (await providers.createProviderConnection({
      provider,
      authType: "apikey",
      name,
      apiKey: `sk-test-${name}`,
      isActive: true,
    })) as { id: string };
  const one = await mk("openai", "one");
  const two = await mk("openai", "two");
  const three = await mk("groq", "three");
  const four = await mk("groq", "four");
  const keep = await mk("mistral", "keep");
  for (const c of [one, two, three, four, keep]) limits.setProviderLimitsCache(c.id, entry);

  await providers.deleteProviderConnection(one.id);
  check(
    "deleting one connection drops its cached quota",
    limits.getProviderLimitsCache(one.id) === null
  );
  await providers.deleteProviderConnections([two.id]);
  check("deleting several drops theirs", limits.getProviderLimitsCache(two.id) === null);
  await providers.deleteProviderConnectionsByProvider("groq");
  check(
    "deleting all of a provider drops theirs",
    limits.getProviderLimitsCache(three.id) === null &&
      limits.getProviderLimitsCache(four.id) === null
  );
  check(
    "other connections keep their cached quota",
    limits.getProviderLimitsCache(keep.id) !== null
  );
  check(
    "the quota list holds only the kept connection",
    JSON.stringify(Object.keys(limits.getAllProviderLimitsCache())) === JSON.stringify([keep.id])
  );
}

process.stdout.write(failed ? `\n${failed} check(s) FAILED\n` : "\nAll checks passed\n");
process.exit(failed ? 1 : 0);
