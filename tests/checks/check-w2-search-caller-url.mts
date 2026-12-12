// A search provider that needs no key may take its base URL from the caller only when no
// connection is stored, and then only a PUBLIC address (src/lib/search/executeWebSearch.ts and the
// search handler): /v1/search callers are not operators, so a caller address on this computer or
// the LAN would let them make the server fetch internal services. A local SearXNG is set on the
// stored connection instead, which may point at this computer. Every request goes to this
// process's own listener on 127.0.0.1; a fetch wrapper set after the app's fetch patch counts and
// refuses every other host, so nothing leaves the machine (169.254.0.1:9 is only ever seen by it).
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

// 1. A local SearXNG set on the stored connection answers (and the search passes the wrapper).
const { createProviderConnection } = await import("../../src/lib/db/providers");
await createProviderConnection({
  provider: "searxng-search",
  authType: "apikey",
  name: "made-up local searxng",
  apiKey: "",
  isActive: true,
  providerSpecificData: { baseUrl: base },
});
await executeWebSearch({ query: "made-up stored", provider: "searxng-search" }).catch(
  (error: any) => console.log(`INFO stored search answered: ${error?.message ?? error}`)
);
check(
  "a stored connection's address on this computer is searched",
  hits.some((p) => p.startsWith("/search")) && seen > 0,
  `paths ${JSON.stringify(hits)}`
);

// Cases 2 and 3 run only when case 1 proved that the search requests pass the wrapper, so an
// unchecked request cannot leave this process.
if (globalThis.fetch !== wrapper || seen === 0) {
  console.log("FAIL set-up: the search did not use the checked fetch; cases 2 and 3 were not run");
  server.close();
  process.exit(1);
}

// 2. With a stored connection, the caller's base URL is not used: the stored address answers.
hits.length = 0;
outside = 0;
await executeWebSearch({
  query: "made-up override",
  provider: "searxng-search",
  provider_options: { baseUrl: "http://169.254.0.1:9/latest" },
}).catch(() => null);
check("a caller base URL never replaces the stored address", outside === 0, `attempts ${outside}`);

// 3. Without a stored connection, a caller address on this computer or a link-local one is
// refused before any request.
const { deleteProviderConnectionsByProvider } = await import("../../src/lib/db/providers");
await deleteProviderConnectionsByProvider("searxng-search");
for (const [label, url] of [
  ["this computer", base],
  ["link-local", "http://169.254.0.1:9/latest"],
] as const) {
  hits.length = 0;
  outside = 0;
  let status: number | null = null;
  try {
    await executeWebSearch({
      query: `made-up ${label}`,
      provider: "searxng-search",
      provider_options: { baseUrl: url },
    });
  } catch (error: any) {
    status = typeof error?.statusCode === "number" ? error.statusCode : null;
  }
  check(`a ${label} caller base URL is not requested`, outside === 0 && hits.length === 0, `attempts ${outside}, paths ${JSON.stringify(hits)}`);
  check(`a ${label} caller base URL is refused with 400`, status === 400, `status ${status}`);
}

server.close();
process.exit(failed ? 1 : 0);
