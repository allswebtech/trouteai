// What the dashboard look of the 1.2.0 tree found, kept fixed:
// - the compression settings link an engine id only when the engine has a page (no 404 link or
//   prefetch), and a level select does not push the switch out of its row;
// - the retention form and its texts offer no period of a removed feature (MCP, agent protocols,
//   gamification);
// - the never-bypass list the security page shows names only routes this tree has;
// - no provider icon is fetched from an outside host;
// - the service worker is registered with a real build id, never "?v=undefined";
// - no text names a guide file, docs page or CLI mode that does not exist;
// - the translator's detection reads a body with a system or developer turn as OpenAI's;
// - the API endpoints filters stack on a phone;
// - the CLI cards draw icons, not emoji or symbol characters a computer may lack a font for.
// The final look of the same tree found, kept fixed:
// - the Health page's title and its status line come from one verdict, the line comes first, and
//   the expected "not ready" answer it reads is no failed request (no console error);
// - every literal link of a page or component (the error pages included) leads to a page that exists;
// - the Runtime page's live feed controls sit under its title, inside the narrow card;
// - on a phone the Search Tools top bar wraps, so Export never sits over the Compare tab;
// - the pricing, runtime, combos, search and media playground pages draw icons, not glyphs;
// - no text names a CLI sign-in or the removed memory engine;
// - the leftover cards of removed providers say names a user knows, with a plural count;
// - the proxy import help shows documentation addresses only, never a real host's.
// In-process, no server:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-ui-gate-mends.mts
import fs from "node:fs";
import path from "node:path";

const say = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  say(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const read = (rel: string) => fs.readFileSync(rel, "utf8");
const DASH = "src/app/(dashboard)/dashboard";

// ── Compression settings: engine links and the control column ──────────────
const { ENGINE_IDS } = await import("../../open-sse/services/compression/engineCatalog.ts");
const withPage = (ENGINE_IDS as string[]).filter((id) =>
  fs.existsSync(path.join(DASH, "context", id, "page.tsx"))
);
let enginePages: ReadonlySet<string> = new Set();
try {
  ({ ENGINE_PAGE_IDS: enginePages } =
    await import("../../src/app/(dashboard)/dashboard/context/settings/enginePages.ts"));
} catch {
  // the set is missing: the checks below fail
}
const linkedWithoutPage = [...enginePages].filter(
  (id) => !fs.existsSync(path.join(DASH, "context", id, "page.tsx"))
);
check(
  "every engine id the panel links has a page",
  enginePages.size > 0 && linkedWithoutPage.length === 0,
  linkedWithoutPage.join(", ")
);
const pageNotLinked = withPage.filter((id) => !enginePages.has(id));
check("every engine with a page is linked", pageNotLinked.length === 0, pageNotLinked.join(", "));
check(
  "the catalog has engines without a page (the case the set exists for)",
  (ENGINE_IDS as string[]).some((id) => !enginePages.has(id))
);
const panel = read(path.join(DASH, "context/settings/CompressionPanel.tsx"));
const hrefs = [...panel.matchAll(/href=\{`\/dashboard\/context\/\$\{id\}`\}/g)].map(
  (m) => m.index ?? 0
);
check(
  "the engine link is drawn only behind the page set",
  hrefs.length === 1 &&
    /ENGINE_PAGE_IDS\.has\(id\)\s*\?\s*\(\s*<Link\s*$/.test(panel.slice(0, hrefs[0]).trimEnd())
);
const levelSelects = [
  ...panel.matchAll(/<Select\b(?:(?!<Select\b|<\/Select>)[\s\S])*?selectClassName="w-28 text-xs"/g),
].map((m) => m[0]);
check(
  "both level selects size their field to the select (no 12rem minimum)",
  levelSelects.length === 2 && levelSelects.every((tag) => /className="w-auto min-w-0"/.test(tag)),
  String(levelSelects.length)
);

const thresholdInput =
  panel.match(/<Input\b(?:(?!<Input\b|\/>)[\s\S])*?inputClassName="w-24"/)?.[0] ?? "";
check(
  "the threshold input sizes its field to the box, so its unit stays in the card",
  /className="w-auto min-w-0"/.test(thresholdInput)
);

// ── Retention form ────────────────────────────────────────────────────────
const storage = read(path.join(DASH, "settings/components/SystemStorageTab.tsx"));
const removedRows = ["mcpAudit", "a2aEvents", "xpAuditLog"].filter((k) =>
  storage.includes(`["${k}"`)
);
check(
  "the retention form has no row of a removed feature",
  removedRows.length === 0,
  removedRows.join(", ")
);
const en = JSON.parse(read("src/i18n/messages/en.json"));
const texts: Array<[string, string]> = [];
const walk = (node: unknown, key: string) => {
  if (typeof node === "string") texts.push([key, node]);
  else if (node && typeof node === "object")
    for (const [k, v] of Object.entries(node)) walk(v, key ? `${key}.${k}` : k);
};
walk(en, "");
const removedTexts = texts.filter(([k]) => /\.retention(McpAudit|A2aEvents|XpAuditLog)$/.test(k));
check("their texts are gone", removedTexts.length === 0, removedTexts.map(([k]) => k).join(", "));

// ── Never-bypass list: each entry is a route of this tree ─────────────────
const { SPAWN_CAPABLE_PREFIXES } =
  await import("../../src/shared/constants/spawnCapablePrefixes.ts");
const hasRoute = (prefix: string) => {
  const rel = prefix.replace(/\/$/, "");
  const base = rel.startsWith("/dashboard/") ? "src/app/(dashboard)" : "src/app";
  const full = path.join(base, rel);
  if (fs.existsSync(full)) return true;
  // a prefix may end inside a folder name (`/api/foo` covers `/api/foo-bar`)
  const parent = path.dirname(full);
  return (
    fs.existsSync(parent) && fs.readdirSync(parent).some((n) => n.startsWith(path.basename(full)))
  );
};
const noRoute = (SPAWN_CAPABLE_PREFIXES as readonly string[]).filter((p) => !hasRoute(p));
check(
  "every never-bypass entry names a route of this tree",
  noRoute.length === 0,
  noRoute.slice(0, 6).join(" ")
);
check(
  "the entries that guard real routes stay",
  [
    "/api/cli-tools/runtime/",
    "/api/headroom/start",
    "/api/db-backups/exportAll",
    "/api/oauth/kiro/auto-import",
  ].every((p) => (SPAWN_CAPABLE_PREFIXES as readonly string[]).includes(p))
);

// ── Provider icons: nothing from an outside host ──────────────────────────
const providerIcon = read("src/shared/components/ProviderIcon.tsx");
const outside = providerIcon.match(/https?:\/\/[^\s"'`]+/g) || [];
check("the provider icon asks no outside host for a logo", outside.length === 0, outside.join(" "));

// ── Service worker address ────────────────────────────────────────────────
const { default: nextConfig } = await import("../../next.config.mjs");
const config = await nextConfig("phase-production-server");
const swId = config?.env?.NEXT_PUBLIC_SW_BUILD_ID;
check(
  "the build sets the service worker id",
  typeof swId === "string" && swId.trim() !== "",
  String(swId)
);
const pwa = read("src/shared/components/PwaRegister.tsx");
check(
  "a build without the id registers /sw.js, never ?v=undefined",
  !/`\/sw\.js\?v=\$\{process\.env/.test(pwa) && /:\s*"\/sw\.js"/.test(pwa)
);

// ── Texts that name what does not exist ───────────────────────────────────
const ownDocs = texts.filter(([, v]) => /(^|[\s(:])\/?docs\/[A-Za-z]/.test(v));
check(
  "no text points at a docs file or page of ours",
  ownDocs.length === 0,
  ownDocs.map(([k]) => k).join(", ")
);
const accessTokens = texts.find(([k]) => k.endsWith(".accessTokensDescription"))?.[1] ?? "";
check(
  "the access tokens text names no remote CLI mode",
  accessTokens !== "" && !/\bCLI\b/.test(accessTokens),
  accessTokens.slice(0, 60)
);

// ── Translator detection ──────────────────────────────────────────────────
const { detectFormat } = await import("../../open-sse/services/provider.ts");
const sys = {
  model: "gpt-4o",
  messages: [
    { role: "system", content: "be brief" },
    { role: "user", content: "hi" },
  ],
  max_tokens: 50,
};
check(
  "a system turn with max_tokens is OpenAI's",
  detectFormat(sys) === "openai",
  detectFormat(sys)
);
const dev = {
  model: "o3",
  messages: [
    { role: "user", content: "hi" },
    { role: "developer", content: "x" },
  ],
  max_tokens: 9,
};
check("a developer turn anywhere is OpenAI's", detectFormat(dev) === "openai", detectFormat(dev));
const claude = {
  model: "claude-x",
  system: "be brief",
  messages: [{ role: "user", content: "hi" }],
  max_tokens: 50,
};
check(
  "a Claude body (top-level system) stays Claude's",
  detectFormat(claude) === "claude",
  detectFormat(claude)
);
const claudeNoSystem = {
  model: "claude-x",
  messages: [{ role: "user", content: "hi" }],
  max_tokens: 50,
};
check(
  "user turns with max_tokens stay Claude's as before",
  detectFormat(claudeNoSystem) === "claude"
);
const odd = { messages: [null, { role: "user", content: "hi" }], max_tokens: 5 };
check(
  "a null turn does not throw",
  (() => {
    try {
      detectFormat(odd);
      return true;
    } catch {
      return false;
    }
  })()
);

// ── API endpoints filters on a phone ──────────────────────────────────────
const endpoints = read(path.join(DASH, "endpoint/ApiEndpointsTab.tsx"));
const filterRow = endpoints.slice(
  endpoints.indexOf("{/* Search & filter"),
  endpoints.indexOf('icon="search"')
);
check(
  "the search and filter row stacks below sm",
  /className="flex flex-col gap-2 sm:flex-row sm:items-center"/.test(filterRow)
);

// ── CLI cards: icons, not glyphs ──────────────────────────────────────────
const glyph = /[\u2600-\u27BF\u2B00-\u2BFF]|[\u{1F000}-\u{1FFFF}]/u;
const glyphFiles = [
  "src/shared/components/cli/CliToolCard.tsx",
  "src/shared/components/cli/CliComparisonCard.tsx",
].filter((f) => glyph.test(read(f)));
check(
  "the CLI cards draw no emoji or symbol character",
  glyphFiles.length === 0,
  glyphFiles.join(", ")
);

// ── Health page: one verdict, the status line first, no failed request ────
{
  const page = read(path.join(DASH, "health/page.tsx"));
  check(
    "the Health title comes from the headline, not from the process status alone",
    /title=\{verdictTitle\}/.test(page) &&
      /const verdictTitle =\s*headline\.kind === "ok"\s*\?\s*t\("healthVerdictReady"\)/.test(
        page
      ) &&
      !/data\.status === "healthy"\s*\?\s*t\("healthVerdictReady"\)/.test(page)
  );
  const layout = page.slice(
    page.indexOf("function HealthLayout"),
    page.indexOf("function HealthSnapshot")
  );
  check(
    "the status line comes before the queue card",
    layout.indexOf("{status ?? null}") > 0 &&
      layout.indexOf("{status ?? null}") < layout.indexOf("<ConcurrencyQueuesCard />") &&
      /status=\{\s*<div\s+role="status"/.test(page)
  );
  check(
    'the verdict waits for the ready answer (no "ready" before it is known)',
    /useState<string \| null \| undefined>\(undefined\)/.test(page) &&
      /\(!data \|\| readyReason === undefined\) && !error/.test(page)
  );
  check(
    "the page asks for the ready answer as a report",
    /fetch\("\/api\/health\/ready\?report=1"\)/.test(page) &&
      !/fetch\("\/api\/health\/ready"\)/.test(page)
  );
  const healthTexts = en.health ?? {};
  check(
    "a not-ready title exists and does not say ready",
    typeof healthTexts.healthVerdictNotReady === "string" &&
      /not ready/i.test(healthTexts.healthVerdictNotReady)
  );
  const { healthHeadline } = await import("../../src/lib/health/headline.ts");
  const kinds = ["starting", "stopping", "database", "model-unavailable"].map(
    (readyReason) => healthHeadline({ processStatus: "healthy", readyReason, issueCount: 0 }).kind
  );
  check(
    'starting, stopping or a dead database is never "all operational"',
    kinds.every((k) => k !== "ok"),
    kinds.join(",")
  );
  const { GET: readyGet } = await import("../../src/app/api/health/ready/route.ts");
  const { markServerReady } = await import("../../src/lib/serverLifecycle.ts");
  markServerReady();
  const ask = async (q: string) => {
    const res = await readyGet(new Request(`http://localhost/api/health/ready${q}`));
    return { status: res.status, body: (await res.json()) as { ready?: boolean; reason?: string } };
  };
  const probe = await ask("");
  const report = await ask("?report=1");
  check(
    "no account: the probe still answers 503",
    probe.status === 503 && probe.body.reason === "no-accounts",
    `${probe.status} ${probe.body.reason}`
  );
  check(
    "no account: the report answers 200 with the same reason",
    report.status === 200 && report.body.ready === false && report.body.reason === "no-accounts",
    `${report.status} ${report.body.reason}`
  );
  const bad = await ask("?report=yes");
  check("a report value other than 1 is refused", bad.status === 400, String(bad.status));
}

// ── Links: every literal internal link leads to a page of this tree ───────
{
  const pageFiles: string[] = [];
  const codeFiles: string[] = [];
  const walkDir = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walkDir(full);
      else if (/\.(tsx|ts)$/.test(e.name)) {
        codeFiles.push(full);
        if (/^page\.(tsx|ts)$/.test(e.name)) pageFiles.push(full);
      }
    }
  };
  walkDir("src/app");
  walkDir("src/shared");
  const routes = pageFiles
    .filter((f) => f.startsWith("src/app"))
    .map((f) =>
      (
        f
          .slice("src/app".length)
          .replace(/\/\([^)]*\)/g, "")
          .replace(/\/page\.(tsx|ts)$/, "") || "/"
      ).replace(/\\/g, "/")
    );
  const routeRes = routes.map(
    (r) =>
      new RegExp(
        "^" +
          r.replace(/[.*+?^${}()|\\]/g, "\\$&").replace(/\\\[[^/]*?\\\]|\[[^/]*?\]/g, "[^/]+") +
          "/?$"
      )
  );
  // A template link is cut at its first `${`: "/quota/" stands for "/quota/<x>".
  const isPage = (href: string) =>
    routeRes.some((re) => re.test(href)) ||
    (href.length > 1 && href.endsWith("/") && routes.some((r) => r.startsWith(href)));
  const errorPages = ["400", "401", "403", "408", "429", "500", "502", "503"].map(
    (c) => `src/app/${c}/page.tsx`
  );
  const linkRe = /href(?:=|:\s*)\{?\s*["'`](\/[^"'`$?#]*)/g;
  const linksOf = (file: string) => [...read(file).matchAll(linkRe)].map((m) => m[1]);
  const errorLinks = [
    ...errorPages,
    "src/app/not-found.tsx",
    "src/app/error.tsx",
    "src/app/global-error.tsx",
    "src/shared/components/ErrorPageScaffold.tsx",
  ].flatMap((f) => linksOf(f).map((h) => [f, h] as const));
  const deadError = errorLinks.filter(([, h]) => !isPage(h));
  check(
    "every link of the error pages leads to a page",
    errorLinks.length >= 16 && deadError.length === 0,
    deadError.map(([f, h]) => `${f} -> ${h}`).join(", ") || `${errorLinks.length} links`
  );
  const isAsset = (h: string) =>
    /^\/(api|v1|v1beta|_next)(\/|$)/.test(h) || /\.[a-z0-9]+$/i.test(h);
  const dead = codeFiles
    .flatMap((f) => linksOf(f).map((h) => [f, h] as const))
    .filter(([, h]) => !isAsset(h) && !isPage(h));
  check(
    "every literal link of a page or component (empty states too) leads to a page",
    dead.length === 0,
    dead
      .slice(0, 6)
      .map(([f, h]) => `${f} -> ${h}`)
      .join(", ")
  );
  const s400 = en.publicSystem?.statusPages?.["400"] ?? {};
  check(
    "the 400 page offers Home, as 1.1.13 did",
    /href: "\/home"/.test(read("src/app/400/page.tsx")) && s400.primaryAction === "Go to Home",
    String(s400.primaryAction)
  );
}

// ── Runtime: the live feed controls stay inside their card ────────────────
{
  const runtime = read(path.join(DASH, "runtime/RuntimePageClient.tsx"));
  const feed = runtime.slice(
    runtime.indexOf("{/* Live Feed */}"),
    runtime.indexOf('<div className="mt-2 flex flex-col gap-1.5 max-h-[640px]')
  );
  check(
    "the live feed header has no trailing row beside its title",
    feed.length > 0 && !/trailing=/.test(feed),
    String(feed.length)
  );
  check(
    "its filter and Clear sit in a wrapping row under the title",
    /<div className="mt-2 flex flex-wrap items-center gap-1\.5">\s*<Select/.test(feed) &&
      /className="w-auto min-w-0"/.test(feed) &&
      feed.indexOf('t("feedClear")') > feed.indexOf("flex-wrap")
  );
}

// ── Search Tools: on a phone Export wraps under the tabs, never over them ───
{
  const bar = read(path.join(DASH, "search-tools/components/SearchToolsTopBar.tsx"));
  const open = bar.match(/<div\s+className="([^"]*)"\s+data-testid="search-tools-topbar"/);
  const cls = open ? open[1].split(/\s+/) : [];
  check(
    "the Search Tools top bar wraps with a gap",
    cls.includes("flex") && cls.includes("flex-wrap") && cls.some((c) => /^gap-/.test(c)),
    open ? open[1] : "no top bar"
  );
}

// ── Pages that drew glyphs: icons now ─────────────────────────────────────
{
  const glyphWide =
    /[\u21BA\u21BB\u2460-\u24FF\u25A0-\u25FF\u2600-\u27BF\u2B00-\u2BFF]|[\u{1F000}-\u{1FFFF}]/u;
  const files = [
    "settings/components/PricingTab.tsx",
    "runtime/RuntimePageClient.tsx",
    "combos/page.tsx",
    "search-tools/components/ResultsPanel.tsx",
    "search-tools/components/SearchConceptCard.tsx",
    "media-providers/components/PlaygroundCard.tsx",
  ].map((f) => path.join(DASH, f));
  const withGlyph = files.filter((f) =>
    read(f)
      .split("\n")
      .some((line) => !/^\s*(\/\/|\*|\/\*)/.test(line) && glyphWide.test(line))
  );
  check(
    "pricing, runtime, combos, search and playground draw no emoji or symbol glyph",
    withGlyph.length === 0,
    withGlyph.map((f) => path.basename(f)).join(", ")
  );
}

// ── Texts of things that do not exist ─────────────────────────────────────
{
  const mfa = texts.find(([k]) => k.endsWith(".mfaDesc"))?.[1] ?? "";
  check(
    "the two-factor text names no CLI sign-in",
    mfa !== "" && !/\bCLI\b/.test(mfa),
    mfa.slice(-50)
  );
  const flag = read("src/shared/constants/featureFlags/RERANK_REMOTE_PROVIDER_NODES.ts");
  const memoryTexts = texts.filter(([, v]) => /memory engine/i.test(v)).map(([k]) => k);
  check(
    "no text or flag names the removed memory engine",
    memoryTexts.length === 0 && !/memory engine/i.test(flag),
    memoryTexts.join(", ")
  );
}

// ── Leftover cards of removed providers: names, plural ────────────────────
{
  const { REMOVED_PROVIDERS } = await import("../../src/shared/constants/removedProviders.ts");
  const noName = Object.entries(REMOVED_PROVIDERS)
    .filter(
      ([, p]) => typeof (p as { name?: unknown }).name !== "string" || !(p as { name: string }).name
    )
    .map(([id]) => id);
  check("every removed provider has its card name", noName.length === 0, noName.join(", "));
  const banner = read(path.join(DASH, "providers/components/DeprecatedProviderBanner.tsx"));
  check(
    "the leftover cards name providers, not ids",
    !/name: row\.provider\b/.test(banner) &&
      !/migrateTo: row\.migrateTo\b/.test(banner) &&
      !/name: pending\.provider\b/.test(banner) &&
      /removedProviderName\(row\.provider\)/.test(banner) &&
      /liveProviderName\(row\.migrateTo\)/.test(banner)
  );
  const p = en.providers ?? {};
  const keys = [
    "deprecatedProviderLeftover",
    "deprecatedProviderLeftoverNoSuccessor",
    "purgeLeftoversConfirm",
  ];
  const bad = keys.filter(
    (k) => typeof p[k] !== "string" || /\(s\)/.test(p[k]) || !/\{n, plural,/.test(p[k])
  );
  check("their counts read as plural forms", bad.length === 0, bad.join(", "));
}

// ── Proxy import help: documentation addresses only ───────────────────────
{
  const help = read(path.join(DASH, "settings/components/proxyRegistryConstants.ts"));
  const isDocOrPrivate = (ip: string) => {
    const [a, b, c] = ip.split(".").map(Number);
    return (
      a === 10 ||
      a === 127 ||
      (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0 && c === 2) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113)
    );
  };
  const ips = help.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g) || [];
  const real = [...new Set(ips.filter((ip) => !isDocOrPrivate(ip)))];
  check(
    "the proxy import help shows no real public address",
    ips.length > 0 && real.length === 0,
    real.join(" ")
  );
}

say(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
