// The /v1/models response cache is bounded: distinct requests (page cursors, prefixes, keys) make
// distinct entries, and the cache keeps at most 64 of them and at most 16 MiB of strings, dropping
// the least recently used first. A body larger than the whole budget is answered but not kept, and
// does not push out what is there. Reads still hit, and the stale-while-revalidate path and the
// test hooks keep working.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-catalog-bound.mts
process.on("warning", () => {});
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

const cache = await import("../../src/app/api/v1/models/catalogCache.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const headers = { corsHeaders: {}, diagnosticHeaders: {} };
let builds = 0;
const build = (body: string) => async () => {
  builds++;
  return { body, headers: { "content-type": "application/json" }, status: 200, cacheTTL: 60_000 };
};
const ask = (cursor: string, body = `{"page":"${cursor}"}`) =>
  cache.resolveCachedCatalogResponse(
    new Request(`http://localhost/v1/models?after=${cursor}`),
    headers,
    build(body),
    `page:${cursor}`
  );

cache.__resetCatalogBuilderRunsForTest();
for (let i = 0; i < 200; i++) await ask(`c${i}`);
const stats = cache.__getCatalogCacheStatsForTest();
check("200 distinct cursors keep at most 64 entries", stats.entries === 64, JSON.stringify(stats));

builds = 0;
await ask("c199");
check("the newest entry still hits", builds === 0);
await ask("c0");
check("the oldest was dropped and is built again", builds === 1);

// Least recently used: touch c150, then add 63 more; c150 survives, c151 does not.
await ask("c150");
for (let i = 0; i < 63; i++) await ask(`d${i}`);
builds = 0;
await ask("c150");
check("a recently read entry is kept", builds === 0);
await ask("c151");
check("an entry not read since goes first", builds === 1);

// Byte budget: a few big bodies.
cache.__resetCatalogBuilderRunsForTest();
const big = "x".repeat(3 * 1024 * 1024); // 6 MiB as UTF-16
for (let i = 0; i < 4; i++) await ask(`big${i}`, big);
const bigStats = cache.__getCatalogCacheStatsForTest();
check(
  "retained strings stay within 16 MiB",
  bigStats.bytes <= 16 * 1024 * 1024 && bigStats.entries === 2,
  JSON.stringify(bigStats)
);

// Larger than the whole budget: answered, not kept, nothing pushed out.
const before = cache.__getCatalogCacheStatsForTest();
const huge = "y".repeat(9 * 1024 * 1024);
const res = await ask("huge", huge);
check("an oversized body is still answered", (await res.text()).length === huge.length);
const afterHuge = cache.__getCatalogCacheStatsForTest();
check(
  "an oversized body is not kept and pushes nothing out",
  afterHuge.entries === before.entries && afterHuge.bytes === before.bytes
);
builds = 0;
await ask("huge", huge);
check("so the next request builds it again", builds === 1);

// Stale-while-revalidate and the expire hook still work on the bounded cache.
cache.__resetCatalogBuilderRunsForTest();
await ask("s1");
cache.__expireCatalogCacheForTest(1);
builds = 0;
const stale = await ask("s1");
check("an expired entry is served stale", stale.status === 200 && builds === 0);
await cache.__flushCatalogBackgroundRefreshForTest();
check("and refreshed in the background", builds === 1);
check(
  "the refresh replaced, not duplicated, the entry",
  cache.__getCatalogCacheStatsForTest().entries === 1
);

// Cost per stored entry at the cap.
cache.__resetCatalogBuilderRunsForTest();
const t0 = performance.now();
for (let i = 0; i < 2000; i++) await ask(`bench${i}`);
const us = ((performance.now() - t0) / 2000) * 1000;
check(
  "a cache write at the cap stays cheap (under 200 us per request)",
  us < 200,
  `${us.toFixed(1)} us`
);

process.stdout.write(failed ? `\n${failed} check(s) FAILED\n` : "\nAll checks passed\n");
process.exit(failed ? 1 : 0);
