// The OpenRouter catalog (src/lib/catalog/openrouterCatalog.ts) is fetched once and then read from
// its cache file until the cache is older than OPENROUTER_CATALOG_TTL_MS, also when that value is
// not a number. As NaN, no cache was ever young enough: every call fetched the catalog from
// OpenRouter again (up to 15 s each) and wrote the cache file again.
// No network: fetch is a stand-in, set after the import, and the check counts its calls.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-catalog-ttl.mts
import { rmSync } from "node:fs";
import { join } from "node:path";

process.on("warning", () => {});
console.warn = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
if (!process.env.DATA_DIR) {
  check("DATA_DIR is set", false);
  process.exit(1);
}

const { getOpenRouterCatalog } = await import("../../src/lib/catalog/openrouterCatalog.ts");

let calls = 0;
globalThis.fetch = (async () => {
  calls++;
  return new Response(JSON.stringify({ data: [{ id: "example/model-a" }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;

const cacheFile = join(process.env.DATA_DIR, "cache", "openrouter-catalog.json");

for (const ttl of ["3600000", "abc"]) {
  rmSync(cacheFile, { force: true });
  calls = 0;
  process.env.OPENROUTER_CATALOG_TTL_MS = ttl;
  const first = await getOpenRouterCatalog();
  if (calls !== 1) {
    // The stand-in was not used; stop before a second call could reach the network.
    check(`OPENROUTER_CATALOG_TTL_MS=${ttl}: the first call uses the stand-in fetch`, false);
    process.exit(1);
  }
  const second = await getOpenRouterCatalog();
  check(
    `OPENROUTER_CATALOG_TTL_MS=${ttl}: the second call reads the cache, no second fetch`,
    first.data.length === 1 && second.fromCache === true && calls === 1,
    `fetches ${calls}, second from cache ${second.fromCache}`
  );
}

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
