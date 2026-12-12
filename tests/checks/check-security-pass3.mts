// Pass-3 security rules of the 1.2.0 port, each with its edge cases:
// - the routes pass 2 brought back (CLI tools, headroom, discovery, copilot, issue agent,
//   relay tokens, shutdown, translator, chaos, the API reference, the v1 limits and keys) each
//   have their tier: LOCAL_ONLY where the route starts a process or probes this computer,
//   ALWAYS_PROTECTED where it issues a credential, writes a CLI's config or ends the process;
// - codex-profiles is local-only for PUT alone, and still always needs sign-in;
// - a relay token opens the relay chat route with REQUIRE_API_KEY on, and nothing else;
// - the MFA session cookie lives as long as the session it carries.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-security-pass3.mts
import { randomUUID } from "node:crypto";
import fs from "node:fs";

process.env.JWT_SECRET = "check-" + randomUUID();
process.env.INITIAL_PASSWORD = "made-up-" + randomUUID();
process.env.REQUIRE_API_KEY = "true";
// Presented keys are looked up by a keyed id under the install key, which needs API_KEY_SECRET.
process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};
const say = (line: string) => process.stdout.write(line + "\n");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  say(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { classifyRoute } = await import("../../src/server/authz/classify.ts");
const routeGuard = await import("../../src/server/authz/routeGuard.ts");

// ── Tiers ────────────────────────────────────────────────────────────────
type Tier = "PUBLIC" | "LOCAL_ONLY" | "ALWAYS_PROTECTED" | "MANAGEMENT" | "CLIENT_API";
const LOCAL = "LOCAL_ONLY" as const;
const KEPT = "ALWAYS_PROTECTED" as const;
const MGMT = "MANAGEMENT" as const;
const CLIENT = "CLIENT_API" as const;
const probing = [
  "claude",
  "cline",
  "codewhale",
  "codex",
  "crush",
  "deepseek-tui",
  "droid",
  "forge",
  "grok-build",
  "jcode",
  "kilo",
  "letta",
  "omp",
  "openclaw",
  "pi",
  "qwen",
  "smelt",
];
const ROUTES: Array<[string, string, Tier]> = [
  ...probing.map((t): [string, string, Tier] => [
    `/api/cli-tools/${t}-settings`,
    "DELETE,GET,POST",
    LOCAL,
  ]),
  ["/api/cli-tools/all-statuses", "GET", LOCAL],
  ["/api/cli-tools/status", "GET", LOCAL],
  ["/api/cli-tools/detect", "GET", LOCAL],
  ["/api/cli-tools/runtime/[toolId]", "GET", LOCAL],
  ["/api/cli-tools/codex-profiles", "PUT", LOCAL],
  ["/api/cli-tools/codex-profiles", "DELETE,GET,PATCH,POST", KEPT],
  ["/api/headroom/start", "POST", LOCAL],
  ["/api/headroom/stop", "POST", LOCAL],
  ["/api/headroom/status", "GET", MGMT],
  ["/api/discovery/results", "GET", LOCAL],
  ["/api/discovery/results/[id]", "DELETE,GET", LOCAL],
  ["/api/discovery/scan", "POST", LOCAL],
  ["/api/discovery/verify/[id]", "POST", LOCAL],
  ["/api/copilot/chat", "POST", LOCAL],
  ["/api/issue-agent/runs", "GET,POST", LOCAL],
  ["/api/shutdown", "POST", KEPT],
  ["/api/restart", "POST", KEPT],
  ["/api/relay/tokens", "GET,POST", KEPT],
  ["/api/relay/tokens/[id]", "DELETE,GET,PATCH", KEPT],
  ["/api/cli-tools/apply", "POST", KEPT],
  ["/api/cli-tools/guide-settings/[toolId]", "GET,POST", KEPT],
  ["/api/cli-tools/hermes-agent-settings", "GET,POST", KEPT],
  ["/api/cli-tools/backups", "DELETE,GET,POST", KEPT],
  ["/api/cli-tools/keys", "GET", KEPT],
  ["/api/log-export/destinations/[id]/test", "POST", KEPT],
  ["/api/cli-tools/config", "GET,POST", MGMT],
  ["/api/cli-tools/logs", "GET", MGMT],
  ["/api/cli-tools/openclaw/auto-order", "GET", MGMT],
  ["/api/cli/connect", "POST", MGMT],
  ["/api/cli/tokens", "GET,POST", MGMT],
  ["/api/cli/tokens/[id]", "DELETE", MGMT],
  ["/api/cli/whoami", "GET", MGMT],
  ["/api/analytics/auto-routing", "GET", MGMT],
  ["/api/chaos/config", "DELETE,GET,PUT", MGMT],
  ["/api/chaos/run", "POST", MGMT],
  ["/api/free-provider-rankings", "GET", MGMT],
  ["/api/intelligence/sync", "DELETE,GET,POST", MGMT],
  ["/api/openapi/spec", "GET", MGMT],
  ["/api/openapi/try", "POST", MGMT],
  ["/api/providers/expiration", "GET", MGMT],
  ["/api/settings/notion", "DELETE,GET,POST", MGMT],
  ["/api/settings/pii/test", "POST", MGMT],
  ["/api/translator/detect", "POST", MGMT],
  ["/api/translator/history", "GET", MGMT],
  ["/api/translator/send", "POST", MGMT],
  ["/api/translator/transform-stream", "POST", MGMT],
  ["/api/translator/translate", "POST", MGMT],
  ["/api/v1/registered-keys", "GET,POST", CLIENT],
  ["/api/v1/registered-keys/[id]", "DELETE,GET", CLIENT],
  ["/api/v1/registered-keys/[id]/revoke", "POST", CLIENT],
  ["/api/v1/accounts/[id]/limits", "GET,PUT", CLIENT],
  ["/api/v1/providers/[provider]/limits", "GET,PUT", CLIENT],
  ["/api/v1/quotas/check", "GET", CLIENT],
  ["/api/v1/issues/report", "POST", CLIENT],
  ["/api/v1/relay/chat/completions", "POST", CLIENT],
];
const concrete = (route: string) =>
  route
    .replace("[toolId]", "claude")
    .replace("[provider]", "codex")
    .replace(/\[id\]/g, "x1");
const tierOf = (path: string, method: string): Tier => {
  const routeClass = classifyRoute(path, method).routeClass as Tier;
  if (routeClass === "PUBLIC" || routeClass === "CLIENT_API") return routeClass;
  if (routeGuard.isLocalOnlyPath(path, method)) return LOCAL;
  if (routeGuard.isAlwaysProtectedPath(path)) return KEPT;
  return routeClass;
};
const wrong: string[] = [];
const missing: string[] = [];
for (const [route, methods, want] of ROUTES) {
  if (!fs.existsSync(`src/app${route}/route.ts`)) missing.push(route);
  for (const method of methods.split(",")) {
    const got = tierOf(concrete(route), method);
    if (got !== want) wrong.push(`${method} ${route}: ${got}, want ${want}`);
  }
}
check(`the ${ROUTES.length} routes are in the tree`, missing.length === 0, missing.join("; "));
check("every route has its tier", wrong.length === 0, wrong.join("; "));
check(
  "codex-profiles: a check without a method counts it local-only (the safe default)",
  routeGuard.isLocalOnlyPath("/api/cli-tools/codex-profiles") === true
);
check(
  "codex-profiles: a trailing slash keeps PUT local-only and GET not",
  routeGuard.isLocalOnlyPath("/api/cli-tools/codex-profiles/", "PUT") === true &&
    routeGuard.isLocalOnlyPath("/api/cli-tools/codex-profiles/", "get") === false
);
check(
  "codex-profiles: a lower-case put is the same as PUT",
  routeGuard.isLocalOnlyPath("/api/cli-tools/codex-profiles", "put") === true
);
check(
  "a CLI's settings route is local-only below its path too",
  tierOf("/api/cli-tools/claude-settings/extra", "GET") === LOCAL
);
check(
  "the bare CLI tools folder is not locked as a whole",
  routeGuard.LOCAL_ONLY_API_PREFIXES.every((p) => p !== "/api/cli-tools/" && p !== "/api/cli-tools")
);
check(
  "every probing CLI route is also refused by the manage-scope bypass",
  ROUTES.filter(([, , t]) => t === LOCAL).every(
    ([route]) => !routeGuard.isLocalOnlyBypassableByManageScope(concrete(route))
  )
);
const stale = [...routeGuard.LOCAL_ONLY_API_PREFIXES, ...routeGuard.ALWAYS_PROTECTED_API_PATHS]
  .map((p) => p.replace(/\/$/, ""))
  .filter((p) => !fs.existsSync(`src/app${p}`));
check("every LOCAL_ONLY and ALWAYS_PROTECTED entry names a route", stale.length === 0, stale.join(", "));

// ── Relay tokens through the client API policy ──────────────────────────
const { NextRequest } = await import("next/server");
const { clientApiPolicy } = await import("../../src/server/authz/policies/clientApi.ts");
const { createRelayToken, toggleRelayToken } = await import("../../src/lib/db/relayProxies.ts");
type Outcome = { allow?: boolean; status?: number; subject?: { kind?: string; id?: string } };
const decide = async (method: string, path: string, headers: Record<string, string> = {}) =>
  (await clientApiPolicy.evaluate({
    request: new NextRequest(`http://localhost:20299${path}`, { method, headers }),
    classification: classifyRoute(path, method),
    requestId: "check",
  })) as Outcome;
const RELAY = "/api/v1/relay/chat/completions";
const live = createRelayToken({ name: "check live" });
const off = createRelayToken({ name: "check off" });
toggleRelayToken(off.id, false);
const old = createRelayToken({
  name: "check old",
  expiresAt: Math.floor(Date.now() / 1000) - 60,
});
const later = createRelayToken({
  name: "check later",
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
});
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

const ok1 = await decide("POST", RELAY, bearer(live.rawToken));
check(
  "a relay token as Bearer opens the relay route with REQUIRE_API_KEY on",
  ok1.allow === true && ok1.subject?.kind === "relay_token",
  JSON.stringify(ok1)
);
check(
  "the subject names the token by its shown prefix, never the secret",
  ok1.subject?.id === `relay_${live.tokenPrefix}` && !String(ok1.subject?.id).includes(live.rawToken)
);
const ok2 = await decide("POST", RELAY, { "x-relay-token": live.rawToken });
check("a relay token as X-Relay-Token opens it too", ok2.allow === true, JSON.stringify(ok2));
const ok3 = await decide("POST", "/v1/relay/chat/completions", bearer(live.rawToken));
check("the /v1 spelling of the route is the same route", ok3.allow === true, JSON.stringify(ok3));
const ok4 = await decide("POST", RELAY, bearer(later.rawToken));
check("a token that expires later is let in", ok4.allow === true, JSON.stringify(ok4));
const ok5 = await decide("POST", RELAY, { authorization: `bearer   ${live.rawToken}  ` });
check("the Bearer word in any case, spaces around the token", ok5.allow === true, JSON.stringify(ok5));
const no1 = await decide("POST", RELAY, bearer("rl_made-up-" + randomUUID()));
check("an unknown relay token is 401", no1.allow === false && no1.status === 401);
const no2 = await decide("POST", RELAY, bearer(off.rawToken));
check("a switched-off relay token is 401", no2.allow === false && no2.status === 401);
const no3 = await decide("POST", RELAY, bearer(old.rawToken));
check("an expired relay token is 401", no3.allow === false && no3.status === 401);
const no4 = await decide("POST", "/api/v1/chat/completions", bearer(live.rawToken));
check(
  "a relay token does not open the plain chat route",
  no4.allow === false && no4.status === 401
);
const no5 = await decide("GET", RELAY, bearer(live.rawToken));
check("a relay token opens POST only", no5.allow === false && no5.status === 401);
const no6 = await decide("POST", "/api/v1/relay/chat/completionsx", bearer(live.rawToken));
check("a neighbour of the relay path is not the relay path", no6.allow === false);
const no7 = await decide("POST", RELAY, { authorization: "Bearer " });
check("an empty Bearer on the relay route is 401", no7.allow === false && no7.status === 401);
const no8 = await decide("POST", RELAY);
check("no credential on the relay route is 401", no8.allow === false && no8.status === 401);

// ── MFA session cookie ──────────────────────────────────────────────────
const { sessionCookieOptions } = await import("../../src/server/auth/mfaRouteSupport.ts");
const { SESSION_MAX_AGE_SECONDS } = await import("../../src/server/auth/dashboardSession.ts");
check(
  "the MFA sign-in cookie lives as long as the session (30 days)",
  sessionCookieOptions(true).maxAge === SESSION_MAX_AGE_SECONDS &&
    SESSION_MAX_AGE_SECONDS === 60 * 60 * 24 * 30
);

say(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
