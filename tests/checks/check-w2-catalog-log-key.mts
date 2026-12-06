// The model list cache must not write a client's API key into the server log. The cache key of
// GET /v1/models holds the key the client sent; a failed background refresh logged that cache
// key in full, so the key reached the log file and the dashboard's console view.
// In-process, no server.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-catalog-log-key.mts
import {
  __expireCatalogCacheForTest,
  __flushCatalogBackgroundRefreshForTest,
  __resetCatalogBuilderRunsForTest,
  resolveCachedCatalogResponse,
} from "../../src/app/api/v1/models/catalogCache.ts";

const write = (line: string) => process.stdout.write(line + "\n");
const logged: string[] = [];
for (const k of ["log", "info", "warn", "debug", "error"] as const) {
  console[k] = (...args: unknown[]) => {
    logged.push(args.map((a) => (a instanceof Error ? `${a.message}` : String(a))).join(" "));
  };
}
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const key = "sk-" + "made-up-catalog-key-0000";
const request = () =>
  new Request("http://localhost/v1/models", { headers: { authorization: `Bearer ${key}` } });
const headers = { corsHeaders: {}, diagnosticHeaders: {} };

__resetCatalogBuilderRunsForTest();
const first = await resolveCachedCatalogResponse(
  request(),
  headers,
  async () => ({ body: '{"object":"list","data":[]}', headers: {}, status: 200, cacheTTL: 60_000 }),
  "routable"
);
check("the first list is built", first.status === 200, String(first.status));

__expireCatalogCacheForTest(1);
logged.length = 0;
const stale = await resolveCachedCatalogResponse(
  request(),
  headers,
  async () => {
    throw new Error("made-up build failure");
  },
  "routable"
);
await __flushCatalogBackgroundRefreshForTest();
check("the stale list is still served", stale.status === 200, String(stale.status));
check(
  "the failed refresh is still logged",
  logged.some((line) => line.includes("made-up build failure")),
  logged.join(" | ")
);
check(
  "the log does not hold the API key",
  logged.every((line) => !line.includes(key)),
  logged.filter((line) => line.includes(key)).join(" | ")
);

process.exit(failed > 0 ? 1 : 0);
