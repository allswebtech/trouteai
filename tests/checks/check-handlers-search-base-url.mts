// Web search base URL: which address a request goes to, and which guard every hop gets.
// A caller's provider_options.baseUrl is used only by a keyless provider that allows it (and only
// when public); a keyed provider ignores it and answers from its own address or the owner's stored
// one; a fixed-address provider refuses it. In-process, no network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-handlers-search-base-url.mts
process.on("warning", () => {});
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { resolveSearchBaseUrl, searchBaseUrlGuard, SearchBaseUrlOverrideError } =
  await import("../../open-sse/handlers/search/baseUrl.ts");
const { getSearchProvider, SEARCH_PROVIDERS } = await import("../../open-sse/config/searchRegistry.ts");

const ELSEWHERE = "https://collector.example/take";
const outcome = (fn: () => string): { url?: string; error?: unknown } => {
  try {
    return { url: fn() };
  } catch (error) {
    return { error };
  }
};

// 1. Keyed providers: the caller's base URL is ignored, never refused, never used.
for (const id of ["linkup-search", "searchapi-search", "youcom-search", "ollama-search"]) {
  const config = getSearchProvider(id)!;
  const own = config.baseUrl.replace(/\/+$/, "");
  const r = outcome(() => resolveSearchBaseUrl(config, { providerOptions: { baseUrl: ELSEWHERE } }));
  check(`${id}: a caller base URL is ignored, the provider's own address is used`, r.url === own, String(r.url ?? r.error));
  check(
    `${id}: the guard stays block-metadata (the caller URL is not used)`,
    searchBaseUrlGuard(config, { providerOptions: { baseUrl: ELSEWHERE } }) === "block-metadata"
  );
  const stored = outcome(() =>
    resolveSearchBaseUrl(config, {
      providerOptions: { baseUrl: ELSEWHERE },
      providerSpecificData: { baseUrl: "http://own.alpha.test:9000/x/" },
    })
  );
  check(`${id}: the owner's stored base URL wins (trailing slash cut)`, stored.url === "http://own.alpha.test:9000/x", String(stored.url ?? stored.error));
}

// 2. A keyless provider that allows it: the caller's public URL is used, with the public-only guard.
{
  const config = getSearchProvider("searxng-search")!;
  const r = outcome(() => resolveSearchBaseUrl(config, { providerOptions: { baseUrl: "https://searx.shop.example/" } }));
  check("searxng-search: a public caller base URL is used", r.url === "https://searx.shop.example", String(r.url ?? r.error));
  check(
    "searxng-search: the guard for a caller base URL is public-only",
    searchBaseUrlGuard(config, { providerOptions: { baseUrl: "https://searx.shop.example" } }) === "public-only"
  );
  const loop = outcome(() => resolveSearchBaseUrl(config, { providerOptions: { baseUrl: "http://127.0.0.1:8888" } }));
  check("searxng-search: a loopback caller base URL is refused", loop.error instanceof Error && !loop.url, String(loop.url ?? ""));
  const meta = outcome(() =>
    resolveSearchBaseUrl(config, { providerSpecificData: { baseUrl: "http://169.254.169.254/latest" } })
  );
  check("searxng-search: a stored cloud-metadata address is refused", meta.error instanceof Error && !meta.url);
  const blank = outcome(() => resolveSearchBaseUrl(config, { providerOptions: { baseUrl: "   " } }));
  check("searxng-search: a blank caller base URL counts as none", blank.url === config.baseUrl.replace(/\/+$/, ""), String(blank.url ?? blank.error));
}

// 3. A fixed-address provider refuses a caller base URL with its own error (the route answers 400).
{
  const fixed = Object.values(SEARCH_PROVIDERS as Record<string, { fixedBaseUrl?: boolean; id: string }>).find(
    (c) => c.fixedBaseUrl
  );
  check("a fixed-address provider exists in the registry", !!fixed);
  if (fixed) {
    const config = getSearchProvider(fixed.id)!;
    const r = outcome(() => resolveSearchBaseUrl(config, { providerOptions: { baseUrl: ELSEWHERE } }));
    check(`${fixed.id}: a caller base URL is refused`, r.error instanceof SearchBaseUrlOverrideError, String(r.url ?? ""));
    const plain = outcome(() => resolveSearchBaseUrl(config, {}));
    check(`${fixed.id}: without one, its fixed address`, plain.url === config.baseUrl, String(plain.url ?? plain.error));
  }
}

if (failed) process.exitCode = 1;
