// A search provider that needs no key may take its base URL from the caller when no connection
// is stored (documented in src/lib/search/executeWebSearch.ts). That address is checked like a
// provider address typed in the dashboard: a local SearXNG works, a link-local or cloud metadata
// address is refused. Every request goes to this process's own listener on 127.0.0.1; a fetch
// wrapper set after the app's fetch patch counts and refuses every other host, so nothing leaves
// the machine (169.254.0.1:9 is only ever seen by that wrapper).
import http from "node:http";

process.env.TROUTEAI_DISABLE_BACKGROUND_SERVICES = "1";
delete process.env.TROUTEAI_ALLOW_PRIVATE_PROVIDER_URLS;
delete process.env.TROUTEAI_ALLOW_LOCAL_PROVIDER_URLS;

const hits: string[] = [];
const server = http.createServer((req, res) => {
  hits.push(String(req.url));
  req.resume();
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ results: [] }));
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
const base = `http://127.0.0.1:${(server.address() as any).port}`;

let failed = false;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failed = true;
}

let outside = 0;
let seen = 0;
await import("../../open-sse/utils/proxyFetch.ts");
const patched = globalThis.fetch;
const wrapper = (async (input: any, init?: any) => {
  seen++;
  const url = new URL(typeof input === "string" ? input : (input?.url ?? String(input)));
  if (url.hostname !== "127.0.0.1") {
    outside++;
    throw new Error(`refused outside address ${url.hostname}`);
  }
  return patched(input, init);
}) as typeof fetch;
globalThis.fetch = wrapper;

const { executeWebSearch } = await import("../../src/lib/search/executeWebSearch");
if (globalThis.fetch !== wrapper || outside > 0) {
  console.log("FAIL set-up: fetch was replaced; nothing was run");
  server.close();
  process.exit(1);
}

// 1. A local SearXNG named by the caller still answers (and the search passes the wrapper).
await executeWebSearch({
  query: "made-up local",
  provider: "searxng-search",
  provider_options: { baseUrl: base },
}).catch(() => null);
check(
  "a caller base URL on this computer is still searched",
  hits.some((p) => p.startsWith("/search")) && seen > 0,
  `paths ${JSON.stringify(hits)}`
);

// 2. A link-local address is refused before any request. Run only when case 1 proved that the
// search requests pass the wrapper, so an unchecked request cannot leave this process.
if (globalThis.fetch !== wrapper || seen === 0) {
  console.log("FAIL set-up: the search did not use the checked fetch; case 2 was not run");
  server.close();
  process.exit(1);
}
let status: number | null = null;
outside = 0;
try {
  await executeWebSearch({
    query: "made-up link-local",
    provider: "searxng-search",
    provider_options: { baseUrl: "http://169.254.0.1:9/latest" },
  });
} catch (error: any) {
  status = typeof error?.statusCode === "number" ? error.statusCode : null;
}
check("a link-local caller base URL is not requested", outside === 0, `attempts ${outside}`);
check("a link-local caller base URL is refused with 400", status === 400, `status ${status}`);

server.close();
process.exit(failed ? 1 : 0);
