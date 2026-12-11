// Behaviour of ours that the dashboard shell and the shared constants keep under the new layout:
// the live socket dials the page's own origin, the open routes, the menu reset of 1.0.12 and 1.0.13,
// the password and key limits, the pinned Claude Code client set (no network lookup), the
// thinking-off rules of the Claude models, keyless providers that stay off until switched on, no
// affiliate or tracking links, REQUIRE_API_KEY on by default, the Poe Web alias, the pinned Cline
// version, the Anthropic cache prices, the request timeline that asks one address only. In-process, no server, no network. Run from the
// repository root:
//   sh tests/checks/run.sh check-ui-shell-restores.mts
import { isLiveWsSameOriginRelayActive, resolveLiveWsUrl } from "../../src/shared/utils/wsPath.ts";
import { isPublicApiRoute } from "../../src/shared/constants/publicApiRoutes.ts";
import {
  SIDEBAR_CHOICE_MADE_KEY,
  SIDEBAR_SECTIONS,
  getSectionItems,
  isUntouchedMinimalMenu,
} from "../../src/shared/constants/sidebarVisibility.ts";
import { updateRequireLoginSchema } from "../../src/shared/validation/schemas/settings.ts";
import { updateKeyPermissionsSchema } from "../../src/shared/validation/schemas/keys.ts";
import { comboRuntimeConfigSchema } from "../../src/shared/validation/schemas/combo.ts";
import { updateSettingsSchema } from "../../src/shared/validation/settingsSchemas.ts";
import * as claudeClient from "../../src/shared/constants/claudeCodeClient.ts";
import { setCliVersionOverrides } from "../../open-sse/config/cliVersions.ts";
import { normalizeThinkingForModel } from "../../src/shared/constants/modelSpecs.ts";
import {
  effectiveBlockedProviders,
  enabledNoAuthAfterSave,
  noAuthKeysOf,
} from "../../src/shared/utils/noAuthProviders.ts";
import { NOAUTH_PROVIDERS } from "../../src/shared/constants/providers/noauth.ts";
import * as providerCatalog from "../../src/shared/constants/providers.ts";
import { buildClineHeaders } from "../../src/shared/utils/clineAuth.ts";
import { TROUTEAI_RESPONSE_HEADERS } from "../../src/shared/constants/headers.ts";
import { DEFAULT_PRICING_FRONTIER } from "../../src/shared/constants/pricing/frontier-labs.ts";
import { DEFAULT_PRICING_OAUTH } from "../../src/shared/constants/pricing/oauth-subscriptions.ts";
import { CLAUDE_SONNET_5_PRICING } from "../../src/shared/constants/pricing/shared-tiers.ts";
import { isVisionModelId } from "../../src/shared/constants/visionModels.ts";
import { STATUS_HEX } from "../../src/shared/constants/statusColors.ts";
import {
  loadTimelineLogs,
  nextTimelineLogs,
  type TimelineLog,
} from "../../src/shared/components/RequestTimeline.utils.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// Nothing in this check may reach the network: a call is recorded and refused.
const outbound: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL) => {
  outbound.push(String(input instanceof Request ? input.url : input));
  throw new Error("no network in this check");
}) as typeof fetch;

// ── The live socket ─────────────────────────────────────────────────────────────────────
const loopback = { protocol: "http:", hostname: "127.0.0.1", host: "127.0.0.1:20128" };
const domain = { protocol: "https:", hostname: "gw.example.test", host: "gw.example.test" };
const defaultUrl = "ws://127.0.0.1:20128/live-ws";
check(
  "live socket: on loopback the page's own port and /live-ws",
  resolveLiveWsUrl({ location: loopback, defaultUrl }) === "ws://127.0.0.1:20128/live-ws",
  String(resolveLiveWsUrl({ location: loopback, defaultUrl }))
);
check(
  "live socket: behind a domain wss on the page's origin",
  resolveLiveWsUrl({ location: domain, defaultUrl }) === "wss://gw.example.test/live-ws"
);
check(
  "live socket: a handshake path is kept on the page's origin",
  resolveLiveWsUrl({ location: domain, defaultUrl, handshakePath: "/base/live-ws" }) ===
    "wss://gw.example.test/base/live-ws"
);
check(
  "live socket: a handshake that says the server is off gives nothing to dial",
  resolveLiveWsUrl({ location: loopback, defaultUrl, handshakeEnabled: false }) === null
);
check(
  "live socket: an explicit address wins",
  resolveLiveWsUrl({ location: loopback, defaultUrl, explicit: "ws://x.test/ws" }) ===
    "ws://x.test/ws"
);
{
  // The handshake's sameOrigin: our live server runs attached to the app server
  // (__trouteaiLiveWsUpgrade), and run-next hands it the main port's /live-ws upgrades.
  const g = globalThis as Record<string, unknown>;
  const before = g.__trouteaiLiveWsUpgrade;
  delete g.__trouteaiLiveWsUpgrade;
  check("live socket: no attached live server, no relay flag: not same-origin", !isLiveWsSameOriginRelayActive());
  g.__trouteaiLiveWsUpgrade = () => {};
  check("live socket: the attached live server makes the main port same-origin", isLiveWsSameOriginRelayActive());
  if (before === undefined) delete g.__trouteaiLiveWsUpgrade;
  else g.__trouteaiLiveWsUpgrade = before;
  check(
    "live socket: a same-origin handshake dials the page's own port, not the live port",
    resolveLiveWsUrl({ location: loopback, defaultUrl, handshakePort: 20132, handshakeSameOrigin: true }) ===
      "ws://127.0.0.1:20128/live-ws"
  );
}

// ── Open routes ─────────────────────────────────────────────────────────────────────────
check("open routes: the readiness probe can be read", isPublicApiRoute("/api/health/ready", "GET"));
check("…but not written", !isPublicApiRoute("/api/health/ready", "POST"));
check("open routes: the tab icon can be read", isPublicApiRoute("/api/settings/favicon", "GET"));
check("open routes: the client API stays open", isPublicApiRoute("/api/v1/chat/completions", "POST"));
for (const path of [
  "/api/oauth/kiro/import",
  "/api/oauth/kiro/auto-import",
  "/api/oauth/cursor/auto-import",
  "/api/monitoring/health",
  "/api/cloud/auth",
  "/api/sync/bundle",
  "/api/launch/sessions",
  "/api/skills/collect/chaos",
  "/api/cli/connect",
  "/api/usage/om-usage-x",
]) {
  check(`open routes: ${path} needs a sign-in`, !isPublicApiRoute(path, "POST") && !isPublicApiRoute(path, "GET"));
}

// ── The menu ────────────────────────────────────────────────────────────────────────────
const legacyMinimal = [
  "endpoints", "combos-live", "quota", "costs-quota-share", "analytics-combo-health",
  "analytics-utilization", "cache", "provider-stats", "activity", "logs", "logs-proxy",
  "logs-console", "logs-timeline", "health", "runtime", "costs", "costs-pricing", "costs-budget",
  "audit", "playground", "settings-general", "settings-appearance", "settings-ai",
  "settings-routing", "settings-resilience", "settings-advanced", "settings-security",
  "settings-feature-flags", "settings-cache", "settings-sidebar",
];
check("menu: the untouched minimal list of 1.0.12/1.0.13 is no choice", isUntouchedMinimalMenu(legacyMinimal, undefined));
check("menu: the same list in another order too", isUntouchedMinimalMenu([...legacyMinimal].reverse(), undefined));
check("menu: with the choice mark it is a choice", !isUntouchedMinimalMenu(legacyMinimal, true));
check("menu: one item hidden is a choice", !isUntouchedMinimalMenu(["audit"], undefined));
check("menu: no list is no reset", !isUntouchedMinimalMenu(undefined, undefined) && !isUntouchedMinimalMenu("x", undefined));
check("menu: the choice mark has its key", SIDEBAR_CHOICE_MADE_KEY === "sidebarChoiceMade");
check(
  "menu: the settings accept the choice mark",
  updateSettingsSchema.safeParse({ [SIDEBAR_CHOICE_MADE_KEY]: true }).success
);
const menuIds = SIDEBAR_SECTIONS.flatMap((section) => getSectionItems(section).map((item) => item.id));
const removedIds = [
  "embedded-services", "context-omniglyph", "context-llmlingua", "acp-agents", "cloud-agents",
  "conductor", "orchestration", "agent-bridge", "traffic-inspector", "webhooks", "mitm-proxy",
  "analytics-evals", "radar", "radar-admin", "audit-mcp", "audit-a2a", "memory", "skills",
  "agent-skills", "mcp", "a2a", "plugins", "leaderboard", "profile", "tokens",
  "gamification-admin", "docs", "issues", "changelog",
];
check(
  "menu: no entry for a removed feature",
  removedIds.every((id) => !menuIds.includes(id as never)),
  removedIds.filter((id) => menuIds.includes(id as never)).join(", ")
);
const external = SIDEBAR_SECTIONS.flatMap(getSectionItems).filter((item) => item.external);
check("menu: no link out of the dashboard", external.length === 0, external.map((i) => i.href).join(", "));

// ── Limits of what the dashboard saves ──────────────────────────────────────────────────
check("password: 7 characters are refused", !updateRequireLoginSchema.safeParse({ password: "a".repeat(7) }).success);
check("password: 8 characters pass", updateRequireLoginSchema.safeParse({ password: "a".repeat(8) }).success);
check("password: more than 200 are refused", !updateRequireLoginSchema.safeParse({ password: "a".repeat(201) }).success);
check("key: a default priority can be saved", updateKeyPermissionsSchema.safeParse({ defaultPriority: "background" }).success);
check("key: an unknown priority is refused", !updateKeyPermissionsSchema.safeParse({ defaultPriority: "urgent" }).success);
check(
  "combo: the per-account ceiling of the adaptive slots is kept",
  comboRuntimeConfigSchema.safeParse({ concurrencyCeilingPerModel: 4 }).success &&
    !comboRuntimeConfigSchema.safeParse({ concurrencyCeilingPerModel: 21 }).success
);
check(
  "settings: keyless providers can be switched on by name",
  updateSettingsSchema.safeParse({ enabledNoAuthProviders: ["x"], enableNoAuthProvider: "x" }).success
);

// ── The Claude Code client ──────────────────────────────────────────────────────────────
delete process.env[claudeClient.CLAUDE_CODE_VERSION_ENV];
claudeClient.noteClaudeCodeClientVersionSetting("");
check(
  "claude client: the pinned set of one build",
  claudeClient.getClaudeCodeClientVersion() === "2.1.319" &&
    claudeClient.getClaudeCodeClientBuildRevision() === "250" &&
    claudeClient.CLAUDE_CODE_SDK_PACKAGE_VERSION === "0.128.0" &&
    claudeClient.CLAUDE_CODE_RUNTIME_VERSION === "v26.12.1" &&
    claudeClient.getClaudeCodeClientBillingVersion() === "2.1.319.250"
);
process.env[claudeClient.CLAUDE_CODE_VERSION_ENV] = "2.1.400";
const fromEnv = claudeClient.getClaudeCodeClientVersion();
const envSource = claudeClient.getClaudeCodeClientVersionSource();
process.env[claudeClient.CLAUDE_CODE_VERSION_ENV] = "not-a-version";
const badEnv = claudeClient.getClaudeCodeClientVersion();
process.env[claudeClient.CLAUDE_CODE_VERSION_ENV] = "2.1.400";
claudeClient.noteClaudeCodeClientVersionSetting("2.1.500");
const fromSetting = claudeClient.getClaudeCodeClientVersion();
setCliVersionOverrides({ claude: "2.1.600" });
const fromDashboard = claudeClient.getClaudeCodeClientVersion();
const dashboardSource = claudeClient.getClaudeCodeClientVersionSource();
setCliVersionOverrides({});
claudeClient.noteClaudeCodeClientVersionSetting("");
delete process.env[claudeClient.CLAUDE_CODE_VERSION_ENV];
check("claude client: the environment changes the version", fromEnv === "2.1.400" && envSource === "env");
check("claude client: an invalid environment value falls back to the pin", badEnv === "2.1.319");
check("claude client: the setting wins over the environment", fromSetting === "2.1.500");
check(
  "claude client: the dashboard override wins over both",
  fromDashboard === "2.1.600" && dashboardSource === "settings"
);
check(
  "claude client: an override keeps the build revision",
  claudeClient.getClaudeCodeClientBuildRevision() === "250"
);
check(
  "claude client: the user agent names the presented version",
  claudeClient.getClaudeCodeUserAgent("cli") === "claude-cli/2.1.319 (external, cli)"
);
check("claude client: no version is looked up on the network", outbound.length === 0, outbound.join(", "));

// ── Thinking off on the Claude models ───────────────────────────────────────────────────
const sonnetOff = normalizeThinkingForModel(
  { thinking: { type: "disabled" }, output_config: { effort: "max" } },
  "claude-sonnet-5-5",
  "claude"
) as Record<string, any>;
check(
  "thinking: Sonnet 5.5 direct gets between_tools for off, effort capped at high",
  sonnetOff.thinking?.type === "between_tools" && sonnetOff.output_config?.effort === "high",
  JSON.stringify(sonnetOff)
);
const opusOff = normalizeThinkingForModel(
  { thinking: { type: "disabled" }, tool_choice: { type: "any" } },
  "claude-opus-5-5",
  "claude"
) as Record<string, any>;
check(
  "thinking: Opus 5.5 drops the refused off and the forced tool choice",
  opusOff.thinking === undefined && opusOff.tool_choice === undefined,
  JSON.stringify(opusOff)
);
const noThinking = normalizeThinkingForModel(
  { tool_choice: "required", messages: [] },
  "claude-fable-5-2",
  "anthropic"
) as Record<string, any>;
check(
  "thinking: a forced tool choice goes also without a thinking field",
  noThinking.tool_choice === undefined && Array.isArray(noThinking.messages)
);
const otherModel = { thinking: { type: "disabled" }, tool_choice: "required" };
check(
  "thinking: a model without these rules is left alone",
  normalizeThinkingForModel(otherModel, "gpt-4o", "openai") === otherModel
);

// ── Keyless providers ───────────────────────────────────────────────────────────────────
const keyless = Object.values(NOAUTH_PROVIDERS as Record<string, { id: string; alias?: string }>);
const first = keyless[0];
const blockedFresh = effectiveBlockedProviders([], [], new Set());
check("keyless: on a fresh install every keyless provider is off", keyless.every((p) => blockedFresh.includes(p.id)));
check("keyless: one switched on is not blocked", !effectiveBlockedProviders([], [first.id], new Set()).includes(first.id));
check("keyless: one with an account of its own is not blocked", !effectiveBlockedProviders([], [], new Set([first.id])).includes(first.id));
check("keyless: the Enable act switches exactly one on", JSON.stringify(enabledNoAuthAfterSave([], [], first.id)) === JSON.stringify([first.id]));
check("keyless: a blocked list naming it switches it off", enabledNoAuthAfterSave([first.id], [first.id]).length === 0);
check("keyless: a list that lacks it changes nothing", enabledNoAuthAfterSave([], [first.id]).includes(first.id));
check("keyless: its keys are its id and alias", noAuthKeysOf(first.id)[0] === first.id && noAuthKeysOf("not-keyless").length === 0);
check("keyless: garbage is no list", effectiveBlockedProviders("x", 7, new Set()).length === keyless.length);

// ── The provider catalogue ──────────────────────────────────────────────────────────────
const groups = Object.entries(providerCatalog).filter(
  ([name, value]) => /_PROVIDERS$/.test(name) && value && typeof value === "object"
) as Array<[string, Record<string, { id?: string; alias?: string; website?: string }>]>;
const entries = groups.flatMap(([, group]) => Object.values(group));
const affiliate = entries.filter((entry) => /[?&](aff|utm_[a-z]+)=/.test(String(entry?.website || "")));
check("catalogue: no affiliate or tracking link", affiliate.length === 0, affiliate.map((e) => e.id).join(", "));
const poeWeb = entries.find((entry) => entry?.id === "poe-web");
check("catalogue: Poe Web has its own alias", poeWeb?.alias === "poe-web", String(poeWeb?.alias));
check("catalogue: the upstream-proxy group is empty", Object.keys((providerCatalog as any).UPSTREAM_PROXY_PROVIDERS || {}).length === 0);

// ── Small constants ─────────────────────────────────────────────────────────────────────
const cline = buildClineHeaders("token") as Record<string, string>;
check("cline: the pinned client version", cline["X-CORE-VERSION"] === "3.8.49", cline["X-CORE-VERSION"]);
check(
  "headers: the fallback and requested-model headers",
  TROUTEAI_RESPONSE_HEADERS.fallback === "X-TRouteAI-Fallback" &&
    TROUTEAI_RESPONSE_HEADERS.requestedModel === "X-TRouteAI-Requested-Model"
);
const sonnet4 = (DEFAULT_PRICING_FRONTIER as any).anthropic["claude-sonnet-4-20250514"];
check(
  "prices: an Anthropic cache read is 0.1x and a 5-minute write 1.25x of the input",
  sonnet4.cached === 0.3 && sonnet4.cache_creation === 3.75
);
const ccSonnet5 = (DEFAULT_PRICING_OAUTH as any).cc["claude-sonnet-5"];
check(
  "prices: Claude Code's Sonnet 5 row is our Sonnet 5 price",
  ccSonnet5 === CLAUDE_SONNET_5_PRICING && ccSonnet5.input === 2 && ccSonnet5.cached === 0.2 && ccSonnet5.cache_creation === 2.5,
  JSON.stringify(ccSonnet5)
);
check("vision: the Claude 5 models see images", ["claude-opus-5", "claude-sonnet-5", "claude-haiku-5"].every(isVisionModelId));
check("colours: the status colours are our palette's", STATUS_HEX.success === "#16a34a" && STATUS_HEX.error === "#dc2626");

// ── The API key gate ────────────────────────────────────────────────────────────────────
// No database value and no env line: /v1 still asks for a key.
delete process.env.REQUIRE_API_KEY;
const { isRequireApiKeyEnabled } = await import("../../src/shared/utils/featureFlags.ts");
check("security: REQUIRE_API_KEY is on by default", isRequireApiKeyEnabled() === true);

// ── The request timeline ────────────────────────────────────────────────────────────────
const asked: string[] = [];
const rows: TimelineLog[] = [
  { id: "1", timestamp: "2026-01-01T00:00:00Z", status: 200, model: "m", provider: "p", account: null, duration: 1, tokens: { in: 1, out: 1 } },
];
const ok = await loadTimelineLogs(async (url) => {
  asked.push(url);
  return { ok: true, json: async () => rows };
}, "key a&b");
check(
  "timeline: one address, the call log, with the key filter encoded",
  asked.length === 1 && asked[0] === "/api/usage/call-logs?limit=200&apiKey=key+a%26b",
  asked.join(" | ")
);
check("timeline: the rows come back", ok.llmOk && ok.logs.length === 1);
const down = await loadTimelineLogs(async () => ({ ok: false, json: async () => [] }));
const thrown = await loadTimelineLogs(async () => {
  throw new Error("offline");
});
check("timeline: a failed poll keeps the bars", nextTimelineLogs(rows, down) === rows && !thrown.llmOk);
const junk = await loadTimelineLogs(async () => ({ ok: true, json: async () => ({ not: "a list" }) }));
check("timeline: an answer that is no list gives no rows", junk.llmOk && junk.logs.length === 0);

write(failed === 0 ? "PASS  all ui-shell restores hold" : `FAIL  ${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
