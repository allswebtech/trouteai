// A caller's provider_options.baseUrl must never send a stored search key to the caller's own
// address. Every address here is this process's own listener on 127.0.0.1 (port from the system),
// and a fetch wrapper set after the app's fetch patch refuses every other host, so nothing leaves
// the machine.
import http from "node:http";

process.env.TROUTEAI_DISABLE_BACKGROUND_SERVICES = "1";
delete process.env.TROUTEAI_ALLOW_PRIVATE_PROVIDER_URLS;

const hits: Array<{ path: string; auth: string }> = [];
const server = http.createServer((req, res) => {
  hits.push({ path: String(req.url), auth: String(req.headers.authorization || "") });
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
function stop(message: string): never {
  console.log(`FAIL ${message}`);
  server.close();
  process.exit(1);
}

let outside = 0;
await import("../../open-sse/utils/proxyFetch.ts");
const patched = globalThis.fetch;
const wrapper = (async (input: any, init?: any) => {
  const url = new URL(typeof input === "string" ? input : (input?.url ?? String(input)));
  if (url.hostname !== "127.0.0.1") {
    outside++;
    throw new Error(`refused outside address ${url.hostname}`);
  }
  return patched(input, init);
}) as typeof fetch;
globalThis.fetch = wrapper;

const { createProviderConnection } = await import("../../src/lib/db/providers");
const { getProviderCredentials } = await import("../../src/sse/services/auth");
const { executeWebSearch } = await import("../../src/lib/search/executeWebSearch");
if (globalThis.fetch !== wrapper || outside > 0)
  stop("set-up: fetch was replaced; nothing was run");

const KEY = "ollama-" + "made-up-stored-key";
await createProviderConnection({
  provider: "ollama-search",
  authType: "apikey",
  name: "alpha",
  apiKey: KEY,
  isActive: true,
  providerSpecificData: { baseUrl: `${base}/stored` },
});
const creds: any = await getProviderCredentials("ollama-search");
if (creds?.providerSpecificData?.baseUrl !== `${base}/stored` || creds?.apiKey !== KEY) {
  stop("set-up: the stored connection does not point at the own listener; no search was run");
}

// 1. Without a caller base URL the search goes to the stored address with the stored key.
await executeWebSearch({ query: "made-up first", provider: "ollama-search" }).catch(() => null);
const first = hits.find((h) => h.path.startsWith("/stored"));
check(
  "a search without a caller base URL goes to the stored address with the stored key",
  !!first && first.auth === `Bearer ${KEY}`
);

// 2. A caller base URL is not used while a stored connection exists.
hits.length = 0;
await executeWebSearch({
  query: "made-up second",
  provider: "ollama-search",
  provider_options: { baseUrl: `${base}/caller` },
}).catch(() => null);
check(
  "a caller base URL does not receive the stored key",
  !hits.some((h) => h.path.startsWith("/caller")),
  `paths ${JSON.stringify(hits.map((h) => h.path))}`
);
check(
  "that search still goes to the stored address",
  hits.some((h) => h.path.startsWith("/stored") && h.auth === `Bearer ${KEY}`)
);
check("no request went to an outside address", outside === 0, `refused ${outside}`);

server.close();
process.exit(failed ? 1 : 0);
