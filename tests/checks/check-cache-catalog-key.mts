// The /v1/models response cache never keeps a client's raw API key: its Map keys (cached answers
// and builds in flight) hold a keyed digest instead. Two different keys still get their own
// entries, one key reuses its entry, and a request without a key keeps its own entry too.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-catalog-key.mts
process.on("warning", () => {});
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

const cache = await import("../../src/app/api/v1/models/catalogCache.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const KEY_A = "sk-test-aaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const KEY_B = "sk-test-bbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const headers = { corsHeaders: {}, diagnosticHeaders: {} };
let builds = 0;
let gate: Promise<void> = Promise.resolve();
const build = async () => {
  builds++;
  await gate;
  return {
    body: `{"n":${builds}}`,
    headers: { "content-type": "application/json" },
    status: 200,
    cacheTTL: 60_000,
  };
};
const req = (key?: string, how: "bearer" | "x-api-key" = "bearer") =>
  new Request("http://localhost/v1/models", {
    headers: key
      ? how === "bearer"
        ? { authorization: `Bearer ${key}` }
        : { "x-api-key": key }
      : {},
  });
const ask = (r: Request) => cache.resolveCachedCatalogResponse(r, headers, build, "v");
const leaks = () =>
  cache.__getCatalogCacheKeysForTest().filter((k) => k.includes(KEY_A) || k.includes(KEY_B));

cache.__resetCatalogBuilderRunsForTest();

// A build in flight: its Map key must not hold the key either.
let open: () => void = () => {};
gate = new Promise<void>((r) => (open = r));
const pending = ask(req(KEY_A));
await new Promise((r) => setImmediate(r));
check(
  "a build in flight is keyed without the raw key",
  cache.__getCatalogCacheKeysForTest().length === 1 && leaks().length === 0,
  cache.__getCatalogCacheKeysForTest().join(",")
);
open();
await pending;
gate = Promise.resolve();

check("a cached answer is keyed without the raw key", leaks().length === 0);
check(
  "the key holds a digest",
  cache
    .__getCatalogCacheKeysForTest()
    .some((k) => k.includes(cache.fingerprintCatalogAuthKey(KEY_A)))
);

builds = 0;
await ask(req(KEY_A));
check("the same key reuses its entry", builds === 0);
await ask(req(KEY_A, "x-api-key"));
check("the same key in x-api-key reuses it too", builds === 0);
await ask(req(KEY_B));
check("another key gets its own entry", builds === 1);
await ask(req());
check("no key gets its own entry", builds === 2);
await ask(req());
check("and reuses it", builds === 2);

const fa = cache.fingerprintCatalogAuthKey(KEY_A);
check("digest is stable within the process", fa === cache.fingerprintCatalogAuthKey(KEY_A));
check("digest differs per key", fa !== cache.fingerprintCatalogAuthKey(KEY_B));
check("digest is 32 hex characters", /^[0-9a-f]{32}$/.test(fa), fa);
check("no key gives an empty part", cache.fingerprintCatalogAuthKey("") === "");
check(
  "a huge key is digested to the same size",
  cache.fingerprintCatalogAuthKey("x".repeat(1_000_000)).length === 32
);

const t0 = performance.now();
for (let i = 0; i < 50_000; i++) cache.fingerprintCatalogAuthKey(KEY_A);
const us = ((performance.now() - t0) * 1000) / 50_000;
check("digest cost per request is small", us < 200, `${us.toFixed(1)} us`);

if (failed === 0) process.stdout.write("PASS  all catalog key checks\n");
process.exit(failed ? 1 : 0);
