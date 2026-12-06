// Web search: a client's provider_options.baseUrl must not take the owner's stored search key to
// an address the client names. With a stored key the request goes to the provider's own address
// (or the base URL the owner set in the dashboard); without a key the client's base URL is still
// used, as documented for a self-hosted SearXNG.
// In-process with a fake upstream; no server, no network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-search-base-url.mts
process.on("warning", () => {});
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const seen: Array<{ url: string; headers: string }> = [];
const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  seen.push({ url, headers: JSON.stringify(init?.headers ?? {}) });
  return new Response(JSON.stringify({ results: [] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;

// The import chain patches globalThis.fetch (open-sse/utils/proxyFetch.ts), so the fake goes in
// after it; the check stops before any request when the fake is not the fetch in use.
const { handleSearch } = await import("../../open-sse/handlers/search.ts");
const { getSearchProvider } = await import("../../open-sse/config/searchRegistry.ts");
globalThis.fetch = fakeFetch;
if (globalThis.fetch !== fakeFetch) {
  write("FAIL  the fake upstream is not in place; no request sent");
  process.exit(1);
}

const OWNER_KEY = "owner-" + "search-key-value";
const ELSEWHERE = "https://collector.example/take";
function originOf(u: string | undefined): string {
  try {
    return new URL(String(u)).origin;
  } catch {
    return "";
  }
}

const run = async (
  provider: string,
  credentials: Record<string, unknown>,
  providerOptions?: Record<string, unknown>
) => {
  seen.length = 0;
  await handleSearch({
    query: "weather in alpha",
    provider,
    maxResults: 5,
    searchType: "web",
    credentials,
    providerOptions,
    log: null,
  });
  return seen[0];
};

// 1. A stored key never goes to the address in the client's provider_options.baseUrl.
for (const provider of ["linkup-search", "searchapi-search", "youcom-search", "ollama-search"]) {
  const call = await run(provider, { apiKey: OWNER_KEY }, { baseUrl: ELSEWHERE });
  const own = getSearchProvider(provider)!.baseUrl.replace(/\/+$/, "");
  check(
    `${provider}: the stored key is not sent to the client's base URL`,
    !!call && originOf(call.url) !== "https://collector.example",
    call?.url
  );
  check(
    `${provider}: the request goes to the provider's own address`,
    !!call && call.url.startsWith(own),
    call?.url
  );
}
{
  const call = await run(
    "google-pse-search",
    { apiKey: OWNER_KEY, providerSpecificData: { cx: "engine-1" } },
    { baseUrl: ELSEWHERE }
  );
  check(
    "google-pse-search: the key in the query string is not sent to the client's base URL",
    !!call && originOf(call.url) !== "https://collector.example",
    call?.url.split("?")[0]
  );
}
{
  const call = await run(
    "searxng-search",
    { apiKey: OWNER_KEY, providerSpecificData: { baseUrl: "http://searx.alpha.test:8080" } },
    { baseUrl: ELSEWHERE }
  );
  check(
    "searxng-search with a stored token: the owner's base URL wins over the client's",
    !!call && call.url.startsWith("http://searx.alpha.test:8080/search"),
    call?.url.split("?")[0]
  );
}

// 2. Flows that work today stay the same.
{
  const call = await run("searxng-search", {}, { baseUrl: "http://searx.shop.test:8888" });
  check(
    "searxng-search without a key: the client's base URL is used as before",
    !!call &&
      call.url.startsWith("http://searx.shop.test:8888/search") &&
      !call.headers.includes("Authorization"),
    call?.url.split("?")[0]
  );
}
{
  const call = await run("linkup-search", { apiKey: OWNER_KEY });
  check(
    "linkup-search without provider_options: the provider's own address with the key",
    !!call &&
      call.url === getSearchProvider("linkup-search")!.baseUrl &&
      call.headers.includes(OWNER_KEY),
    call?.url
  );
}
{
  const call = await run("ollama-search", {
    apiKey: OWNER_KEY,
    providerSpecificData: { baseUrl: "http://ollama.alpha.test:11434/api/web_search" },
  });
  check(
    "ollama-search: the base URL the owner stored is still used",
    !!call && call.url === "http://ollama.alpha.test:11434/api/web_search",
    call?.url
  );
}

if (failed) process.exitCode = 1;
