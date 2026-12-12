// The pages that came back with the dashboard layout (CLI tools, agents, translator, chaos,
// discovery, relay, free provider rankings, API endpoints, access tokens) and what TRouteAI
// changes on them: a key is always asked for (the server needs one by default, so no
// placeholder key and no cloud mode), no tunnel, cloud or MITM address is offered, the VS Code
// alias card sits on the Endpoint page and links to a page that exists, passkeys are managed on
// the Security page, and API errors are read from the error envelope. In-process, no server.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-ui-pages-cli-tools.mts
import fs from "node:fs";
import path from "node:path";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const DASH = path.resolve("src/app/(dashboard)/dashboard");
const read = (rel: string) => fs.readFileSync(path.join(DASH, rel), "utf8");
const filesUnder = (rel: string): string[] => {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
    }
  };
  walk(path.join(DASH, rel));
  return out;
};

// ── The pages are there ──────────────────────────────────────────────────────────────────────
const PAGES = [
  "translator",
  "chaos",
  "discovery",
  "relay",
  "free-provider-rankings",
  "cli-code",
  "cli-code/[id]",
  "cli-agents",
  "cli-agents/[id]",
  "api-endpoints",
  "settings/access-tokens",
];
const noPage = PAGES.filter((page) => !fs.existsSync(path.join(DASH, page, "page.tsx")));
check("every page that came back has its page file", noPage.length === 0, noPage.join(" "));

// ── The Apply button of the Codex card ───────────────────────────────────────────────────────
const { isApplyDisabled } = await import(
  "../../src/app/(dashboard)/dashboard/cli-code/components/codexButtonState.ts"
);
check("Apply waits for a model", isApplyDisabled({ selectedModel: "", selectedApiKey: "k1", apiKeys: [1] }));
check(
  "Apply waits for a key while keys exist and none is picked",
  isApplyDisabled({ selectedModel: "m", selectedApiKey: "", apiKeys: [1, 2] })
);
check(
  "Apply is open with a model and a picked key",
  !isApplyDisabled({ selectedModel: "m", selectedApiKey: "k1", apiKeys: [1, 2] })
);
check(
  "Apply is open with no key made yet (the key is added later)",
  !isApplyDisabled({ selectedModel: "m", selectedApiKey: "", apiKeys: [] }) &&
    !isApplyDisabled({ selectedModel: "m", selectedApiKey: null, apiKeys: null })
);

// ── No cloud mode, placeholder key, tunnel or MITM on the CLI pages ──────────────────────────
const cliFiles = [...filesUnder("cli-code"), ...filesUnder("cli-agents")];
const offending = (re: RegExp) =>
  cliFiles.filter((file) => re.test(fs.readFileSync(file, "utf8"))).map((f) => path.basename(f));
check("the CLI pages have files", cliFiles.length > 20, String(cliFiles.length));
let hits = offending(/cloudEnabled|NEXT_PUBLIC_CLOUD_URL|cloudUrl/);
check("no cloud mode on the CLI pages", hits.length === 0, hits.join(" "));
hits = offending(/sk_trouteai/);
check("no placeholder key is written or shown (the server asks for a real key)", hits.length === 0, hits.join(" "));
hits = offending(/\/api\/tunnels\/|cloudflared|ngrok|tailscale/i);
check("no tunnel address is offered", hits.length === 0, hits.join(" "));
hits = offending(/AntigravityToolCard|antigravity-mitm|mitmToolHosts/);
check("no MITM card (its proxy server is not part of TRouteAI)", hits.length === 0, hits.join(" "));
check("the Antigravity card file is not there", !fs.existsSync(path.join(DASH, "cli-code/components/AntigravityToolCard.tsx")));
const claude = read("cli-code/components/ClaudeToolCard.tsx");
check(
  "the Claude Code sample always names a key",
  /ANTHROPIC_AUTH_TOKEN: "<API_KEY_FROM_DASHBOARD>"/.test(claude)
);
const grok = read("cli-code/components/GrokBuildToolCard.tsx");
check(
  "Grok Build offers the local address, saved and custom ones only",
  /id: "local"/.test(grok) && /CUSTOM_ENDPOINT/.test(grok) && !/id: "cloud"/.test(grok)
);

// ── The Endpoint page and the VS Code alias card ─────────────────────────────────────────────
const endpoint = read("endpoint/EndpointPageClient.tsx");
check(
  "the Endpoint page shows the VS Code alias card",
  /import VscodeTokenAliasCard from "\.\/VscodeTokenAliasCard"/.test(endpoint) &&
    /<VscodeTokenAliasCard\b/.test(endpoint)
);
const alias = read("endpoint/VscodeTokenAliasCard.tsx");
const links = [...alias.matchAll(/href="(\/dashboard\/[^"]+)"/g)].map((m) => m[1]);
const dead = links.filter((href) => !fs.existsSync(path.join(DASH, href.replace("/dashboard/", ""), "page.tsx")));
check("the alias card links to pages that exist", links.length > 0 && dead.length === 0, dead.join(" "));
const apiTab = read("endpoint/ApiEndpointsTab.tsx");
check("the API endpoints tab links no file of the removed docs site", !/\/docs\/openapi\.yaml/.test(apiTab));

// ── Passkeys ─────────────────────────────────────────────────────────────────────────────────
const security = read("settings/components/SecurityTab.tsx");
check(
  "passkeys are managed on the Security page",
  /import PasskeysCard from "\.\.\/\.\.\/profile\/components\/PasskeysCard"/.test(security) &&
    /<PasskeysCard \/>/.test(security)
);

// ── API errors read from the envelope ────────────────────────────────────────────────────────
const ENVELOPE_READERS = [
  "translator/components/advanced/StreamTransformerAccordion.tsx",
  "translator/components/advanced/CompressionPreviewAccordion.tsx",
  "translator/components/advanced/TestBenchAccordion.tsx",
  "discovery/DiscoveryPageClient.tsx",
  "relay/RelayProxyClient.tsx",
  "chaos/useChaosConfigPersistence.ts",
  "chaos/useChaosTestRun.ts",
  "endpoint/ApiEndpointsTab.tsx",
];
const noEnvelope = ENVELOPE_READERS.filter((rel) => !/extractApiErrorMessage\(/.test(read(rel)));
check("the brought pages read API errors from the envelope", noEnvelope.length === 0, noEnvelope.join(" "));
const raw = [...filesUnder("translator"), ...filesUnder("discovery"), ...filesUnder("relay"), ...filesUnder("chaos")]
  .filter((file) => /String\(data\.error\)|data\.error \?\?|data\?\.error\?\.message \|\|/.test(fs.readFileSync(file, "utf8")))
  .map((f) => path.basename(f));
check("no page shows an error object as text", raw.length === 0, raw.join(" "));
const { extractApiErrorMessage } = await import("../../src/shared/http/apiErrorMessage.ts");
check(
  "an envelope error shows its message, a string error itself, anything else the fallback",
  extractApiErrorMessage({ error: { code: "X", message: "Bad input" } }, "f") === "Bad input" &&
    extractApiErrorMessage({ error: "Plain" }, "f") === "Plain" &&
    extractApiErrorMessage(null, "f") === "f" &&
    extractApiErrorMessage({ error: {} }, "f") === "f"
);

process.exit(failed ? 1 : 0);
