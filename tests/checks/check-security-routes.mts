// Pass-2 security rules of the 1.2.0 port, each with its edge cases:
// - every API route upstream added has its tier in the authz pipeline: PUBLIC only where the
//   handler checks its own credential, LOCAL_ONLY where it starts a process or a browser on this
//   computer, ALWAYS_PROTECTED where it hands out stored data in bulk or replaces it, else
//   MANAGEMENT (sign-in needed); no list entry names a route that does not exist;
// - scoped CLI access tokens (`oma_`): the needed scope by method and path, the verdicts, and the
//   management policy honouring them before API keys;
// - the auth subject a route reads back from the pipeline's headers;
// - outbound calls built from a request (remote images) reach public addresses only, unless
//   private addresses are switched on; owner-configured provider nodes keep the local-first rule;
// - the keyless switch: the boot seeds it once from the owner's combos.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-security-routes.mts
import { randomUUID } from "node:crypto";
import fs from "node:fs";

process.env.JWT_SECRET = "check-" + randomUUID();
process.env.INITIAL_PASSWORD = "made-up-" + randomUUID();
delete process.env.TROUTEAI_PEER_STAMP_TOKEN;
delete process.env.TROUTEAI_ALLOW_PRIVATE_PROVIDER_URLS;
delete process.env.TROUTEAI_ALLOW_LOCAL_PROVIDER_URLS;
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};
const say = (line: string) => process.stdout.write(line + "\n");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  say(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { classifyRoute } = await import("../../src/server/authz/classify.ts");
const routeGuard = await import("../../src/server/authz/routeGuard.ts");

// ── Tiers of the new routes ──────────────────────────────────────────────
type Tier = "PUBLIC" | "LOCAL_ONLY" | "ALWAYS_PROTECTED" | "MANAGEMENT";
const ROUTES: Array<[string, string, Tier]> = [
  ["/api/admin/proxy-pool-visibility", "GET", "MANAGEMENT"],
  ["/api/cli-tools/whycodes-settings", "GET,POST", "LOCAL_ONLY"],
  ["/api/conversations/[id]", "GET", "MANAGEMENT"],
  ["/api/conversations/[id]/tree", "GET", "MANAGEMENT"],
  ["/api/conversations", "GET", "MANAGEMENT"],
  ["/api/cursor-cli/[...path]", "GET,POST", "PUBLIC"],
  ["/api/health", "GET", "PUBLIC"],
  ["/api/intelligence/overrides", "DELETE,POST", "MANAGEMENT"],
  ["/api/jobs/[id]/disable", "POST", "LOCAL_ONLY"],
  ["/api/jobs/[id]/enable", "POST", "LOCAL_ONLY"],
  ["/api/jobs/[id]/run-now", "POST", "LOCAL_ONLY"],
  ["/api/jobs/[id]/runs", "GET", "LOCAL_ONLY"],
  ["/api/jobs", "GET", "LOCAL_ONLY"],
  ["/api/key-templates/[id]", "DELETE,GET,PATCH", "MANAGEMENT"],
  ["/api/key-templates", "GET,POST", "MANAGEMENT"],
  ["/api/keys/[id]/access", "POST", "MANAGEMENT"],
  ["/api/keys/[id]/self-service", "GET,PUT", "MANAGEMENT"],
  ["/api/keys/[id]/template-policy", "GET", "MANAGEMENT"],
  ["/api/keys/import", "POST", "MANAGEMENT"],
  ["/api/log-export/destinations/[id]", "DELETE,GET,PUT", "ALWAYS_PROTECTED"],
  ["/api/log-export/destinations/[id]/run", "POST", "ALWAYS_PROTECTED"],
  ["/api/log-export/destinations", "GET,POST", "ALWAYS_PROTECTED"],
  ["/api/log-export/status", "GET", "ALWAYS_PROTECTED"],
  ["/api/log-export/types", "GET", "ALWAYS_PROTECTED"],
  ["/api/modality-bridge/stats", "GET", "MANAGEMENT"],
  ["/api/models/new/acknowledge", "POST", "MANAGEMENT"],
  ["/api/models/new", "GET", "MANAGEMENT"],
  ["/api/models/probe", "DELETE,GET,POST", "MANAGEMENT"],
  ["/api/monitoring/compression", "GET", "MANAGEMENT"],
  ["/api/monitoring/model-health", "GET", "MANAGEMENT"],
  ["/api/oauth/[provider]/import-export", "POST", "MANAGEMENT"],
  ["/api/oauth/chatgpt/session", "POST", "MANAGEMENT"],
  ["/api/oauth/cursor/login/cancel", "POST", "MANAGEMENT"],
  ["/api/oauth/cursor/login/poll", "POST", "MANAGEMENT"],
  ["/api/oauth/cursor/login/start", "POST", "MANAGEMENT"],
  ["/api/oauth/trae/authorize-state", "POST", "MANAGEMENT"],
  ["/api/pricing/unpriced-usage", "GET", "MANAGEMENT"],
  ["/api/provider-models/validate-and-add", "POST", "MANAGEMENT"],
  ["/api/providers/[id]/chatgpt-web-codex-doctor", "GET", "LOCAL_ONLY"],
  ["/api/providers/[id]/fal", "DELETE,GET,PUT", "MANAGEMENT"],
  ["/api/providers/[id]/ping", "POST", "MANAGEMENT"],
  ["/api/providers/[id]/refresh-cursor", "POST", "LOCAL_ONLY"],
  ["/api/providers/[id]/refresh-token", "POST", "MANAGEMENT"],
  ["/api/providers/[id]/test-message", "GET,POST,PUT", "MANAGEMENT"],
  ["/api/providers/codex-cooldown", "POST", "MANAGEMENT"],
  ["/api/providers/cursor/agent-availability", "GET", "LOCAL_ONLY"],
  ["/api/providers/deprecated", "GET,POST", "MANAGEMENT"],
  ["/api/providers/devin-cli-agentic/auth-status", "GET", "LOCAL_ONLY"],
  ["/api/providers/free-onboarding", "GET,POST", "MANAGEMENT"],
  ["/api/providers/openrouter-stats", "GET", "MANAGEMENT"],
  ["/api/providers/sync-models", "POST", "MANAGEMENT"],
  ["/api/providers/volcengine-plan/connect/[sessionId]/cancel", "POST", "LOCAL_ONLY"],
  ["/api/providers/volcengine-plan/connect/[sessionId]/code", "POST", "LOCAL_ONLY"],
  ["/api/providers/volcengine-plan/connect/[sessionId]/identity", "POST", "LOCAL_ONLY"],
  ["/api/providers/volcengine-plan/connect/[sessionId]/resend", "POST", "LOCAL_ONLY"],
  ["/api/providers/volcengine-plan/connect/[sessionId]/status", "GET", "LOCAL_ONLY"],
  ["/api/providers/volcengine-plan/connect", "POST", "LOCAL_ONLY"],
  ["/api/providers/web-session-contract", "GET", "MANAGEMENT"],
  ["/api/quota/pools/[id]/schedules", "GET,PUT", "MANAGEMENT"],
  ["/api/resilience/connections", "GET", "LOCAL_ONLY"],
  ["/api/resilience/cooldowns", "GET,POST", "MANAGEMENT"],
  ["/api/settings/backup/export", "POST", "ALWAYS_PROTECTED"],
  ["/api/settings/backup/import", "POST", "ALWAYS_PROTECTED"],
  ["/api/settings/banked-reset-auto/history", "GET", "MANAGEMENT"],
  ["/api/settings/cache-config/embedding-options", "GET", "MANAGEMENT"],
  ["/api/settings/cache-config/test-embedding", "POST", "MANAGEMENT"],
  ["/api/settings/cli-versions", "GET,PUT", "MANAGEMENT"],
  ["/api/settings/codex-wakeups", "GET,POST", "MANAGEMENT"],
  ["/api/settings/database/integrity-check", "POST", "ALWAYS_PROTECTED"],
  ["/api/settings/openrouter-routing", "GET,PUT", "MANAGEMENT"],
  ["/api/settings/pii", "GET,PUT", "MANAGEMENT"],
  ["/api/settings/proxies/operator-egress", "POST", "MANAGEMENT"],
  ["/api/settings/proxies/pool/egress-observation", "GET", "MANAGEMENT"],
  ["/api/settings/proxies/pool/member-egress", "GET", "MANAGEMENT"],
  ["/api/settings/proxies/pool/uniform-egress", "GET", "MANAGEMENT"],
  ["/api/settings/proxies/traffic", "GET", "MANAGEMENT"],
  ["/api/settings/quota/state", "GET,OPTIONS,POST", "MANAGEMENT"],
  ["/api/settings/transfer/catalog", "GET", "ALWAYS_PROTECTED"],
  ["/api/settings/transfer/export", "POST", "ALWAYS_PROTECTED"],
  ["/api/settings/transfer/import", "POST", "ALWAYS_PROTECTED"],
  ["/api/settings/transfer/preview", "POST", "ALWAYS_PROTECTED"],
  ["/api/system/metrics", "GET", "MANAGEMENT"],
  ["/api/teams/[id]/members", "DELETE,GET,PUT", "MANAGEMENT"],
  ["/api/teams/[id]", "DELETE,GET,PATCH", "MANAGEMENT"],
  ["/api/teams/[id]/usage", "GET", "MANAGEMENT"],
  ["/api/teams", "GET,POST", "MANAGEMENT"],
  ["/api/telegram/update", "POST", "PUBLIC"],
  ["/api/trouteai/route/preview", "POST", "MANAGEMENT"],
  ["/api/trouteai/status", "GET", "MANAGEMENT"],
  ["/api/usage/availability", "GET", "MANAGEMENT"],
  ["/api/usage/by-run", "GET", "MANAGEMENT"],
  ["/api/usage/call-logs/filters", "GET", "MANAGEMENT"],
  ["/api/usage/combo-trace/[id]", "GET", "MANAGEMENT"],
  ["/api/usage/glm-reset-card", "GET,POST", "MANAGEMENT"],
  ["/api/usage/key-quota", "DELETE,GET,POST", "MANAGEMENT"],
  ["/api/usage/local-summary", "GET", "MANAGEMENT"],
  ["/api/usage/reprice", "GET,POST", "MANAGEMENT"],
];
const concrete = (route: string) =>
  route
    .replace("[...path]", "auth/check")
    .replace("[provider]", "codex")
    .replace("[sessionId]", "s1")
    .replace(/\[id\]/g, "x1");
const tierOf = (path: string, method: string): Tier => {
  const routeClass = classifyRoute(path, method).routeClass;
  if (routeClass === "PUBLIC") return "PUBLIC";
  if (routeGuard.isLocalOnlyPath(path, method)) return "LOCAL_ONLY";
  if (routeGuard.isAlwaysProtectedPath(path)) return "ALWAYS_PROTECTED";
  return routeClass === "MANAGEMENT" ? "MANAGEMENT" : (routeClass as Tier);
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
check(`the ${ROUTES.length} new routes are in the tree`, missing.length === 0, missing.join("; "));
check("every new route has its tier", wrong.length === 0, wrong.join("; "));
// A public route is public for the methods its handler takes only where that is the design.
check("POST /api/health is not public", tierOf("/api/health", "POST") === "MANAGEMENT");
check(
  "a sibling of a public prefix is not public",
  tierOf("/api/telegramx/update", "POST") === "MANAGEMENT"
);
check(
  "a LOCAL_ONLY pattern covers a volcengine sub-path in any depth",
  tierOf("/api/providers/volcengine-plan/connect/s1/code/more", "POST") === "LOCAL_ONLY"
);
check(
  "the local-only Cursor login is narrow: the generic refresh stays MANAGEMENT",
  tierOf("/api/providers/x1/refresh", "POST") === "MANAGEMENT"
);
check(
  "the removed daily check-in has no entry",
  !routeGuard.ALWAYS_PROTECTED_API_PATHS.includes("/api/settings/checkin")
);
check(
  "the removed CLIProxy management API has no entry",
  !routeGuard.ALWAYS_PROTECTED_API_PATHS.some((p) => p.startsWith("/api/v0"))
);
const stale = [...routeGuard.LOCAL_ONLY_API_PREFIXES, ...routeGuard.ALWAYS_PROTECTED_API_PATHS]
  .map((p) => p.replace(/\/$/, ""))
  .filter((p) => !fs.existsSync(`src/app${p}`));
check("every LOCAL_ONLY and ALWAYS_PROTECTED entry names a route", stale.length === 0, stale.join(", "));

// ── Access-token scopes ──────────────────────────────────────────────────
const { inferRequiredScope, ADMIN_SCOPE_PREFIXES } =
  await import("../../src/server/authz/accessScopes.ts");
const scopeCases: Array<[string, string, string]> = [
  ["GET", "/api/providers", "read"],
  ["HEAD", "/api/combos", "read"],
  ["POST", "/api/combos", "write"],
  ["DELETE", "/api/combos/x1", "write"],
  ["POST", "/api/providers", "admin"],
  ["GET", "/api/providers/x1", "read"],
  ["POST", "/api/keys", "admin"],
  ["GET", "/api/keys", "read"],
  ["GET", "/api/keys/x1/reveal", "admin"],
  ["GET", "/api/oauth/codex/start", "admin"],
  ["GET", "/api/auth/status", "admin"],
  ["GET", "/api/cli/tokens", "admin"],
  ["PUT", "/api/settings", "admin"],
  ["PUT", "/api/settings/", "admin"],
  ["GET", "/api/settings", "read"],
  ["PUT", "/api/settings/proxies", "write"],
  ["POST", "/api/settings/system-prompt", "admin"],
  ["GET", "/api/authz-inventory", "read"],
  ["POST", "/api/key-templates", "admin"],
  ["post", "/api/resilience/cooldowns", "admin"],
  ["", "", "read"],
];
for (const [method, path, want] of scopeCases) {
  const got = inferRequiredScope(method, path);
  check(`scope of ${method || "(none)"} ${path || "(none)"} is ${want}`, got === want, got);
}
check(
  "no scope list names a removed feature",
  !ADMIN_SCOPE_PREFIXES.some((p: string) => /\/(mcp|services|policy)$/.test(p))
);

const { evaluateAccessTokenAuth, extractBearer } =
  await import("../../src/server/authz/accessTokenAuth.ts");
const { createAccessToken, revokeAccessToken } = await import("../../src/lib/db/accessTokens.ts");
const req = (method: string, path: string, auth?: string) =>
  new Request(`http://localhost:20299${path}`, {
    method,
    headers: auth === undefined ? {} : { authorization: auth },
  });
check("no Authorization: absent", evaluateAccessTokenAuth(req("GET", "/api/combos")).kind === "absent");
check(
  "an API key is not an access token",
  evaluateAccessTokenAuth(req("GET", "/api/combos", "Bearer sk-made-up")).kind === "absent"
);
check(
  "a URL-borne token is never read",
  extractBearer(new Request("http://localhost:20299/api/combos?token=oma_x")) === null
);
check(
  "an unknown oma_ token is invalid",
  evaluateAccessTokenAuth(req("GET", "/api/combos", "Bearer oma_made-up")).kind === "invalid"
);
const readToken = createAccessToken({ name: "check read", scope: "read" });
const ok = evaluateAccessTokenAuth(req("GET", "/api/combos", `Bearer ${readToken.secret}`));
check("a read token may read", ok.kind === "ok" && ok.scope === "read", JSON.stringify(ok));
const low = evaluateAccessTokenAuth(req("POST", "/api/combos", `bearer  ${readToken.secret}`));
check(
  "a read token may not write (any Bearer spelling)",
  low.kind === "insufficient" && low.have === "read" && low.need === "write",
  JSON.stringify(low)
);
const writeToken = createAccessToken({ name: "check write", scope: "write" });
const keys = evaluateAccessTokenAuth(req("POST", "/api/keys", `Bearer ${writeToken.secret}`));
check("a write token may not create keys", keys.kind === "insufficient" && keys.need === "admin");
revokeAccessToken(readToken.record.id);
check(
  "a revoked token is invalid",
  evaluateAccessTokenAuth(req("GET", "/api/combos", `Bearer ${readToken.secret}`)).kind ===
    "invalid"
);
const expired = createAccessToken({
  name: "check expired",
  scope: "admin",
  expiresAt: new Date(Date.now() - 60_000).toISOString(),
});
check(
  "an expired token is invalid",
  evaluateAccessTokenAuth(req("GET", "/api/combos", `Bearer ${expired.secret}`)).kind === "invalid"
);

// The management policy: a token is judged before API keys, with its own answers.
const { NextRequest } = await import("next/server");
const { managementPolicy } = await import("../../src/server/authz/policies/management.ts");
const decide = (method: string, path: string, auth?: string) =>
  managementPolicy.evaluate({
    request: new NextRequest(`http://localhost:20299${path}`, {
      method,
      headers: auth === undefined ? {} : { authorization: auth },
    }),
    classification: classifyRoute(path, method),
    requestId: "check",
  });
const adminToken = createAccessToken({ name: "check admin", scope: "admin" });
const allowed = (await decide("POST", "/api/combos", `Bearer ${writeToken.secret}`)) as {
  allow?: boolean;
  subject?: { label?: string };
};
check(
  "policy: a write token is let in for a write",
  allowed.allow === true && allowed.subject?.label === "access-token:write",
  JSON.stringify(allowed)
);
const refused = (await decide("POST", "/api/keys", `Bearer ${writeToken.secret}`)) as {
  allow?: boolean;
  status?: number;
  code?: string;
};
check(
  "policy: a write token is refused 403 AUTH_SCOPE on keys",
  refused.allow === false && refused.status === 403 && refused.code === "AUTH_SCOPE",
  JSON.stringify(refused)
);
const unknown = (await decide("GET", "/api/combos", "Bearer oma_made-up")) as {
  status?: number;
};
check("policy: an unknown token is 401", unknown.status === 401, JSON.stringify(unknown));
const none = (await decide("GET", "/api/combos")) as { status?: number };
check("policy: no credential is still 401", none.status === 401, JSON.stringify(none));
const local = (await decide("GET", "/api/jobs", `Bearer ${adminToken.secret}`)) as {
  status?: number;
  code?: string;
};
check(
  "policy: an admin token from afar does not open a LOCAL_ONLY route",
  local.status === 403 && local.code === "LOCAL_ONLY",
  JSON.stringify(local)
);

// ── The auth subject read back by routes ─────────────────────────────────
const { readSubjectFromHeaders, assertAuth, AuthzAssertionError } =
  await import("../../src/server/authz/assertAuth.ts");
const stamped = new Headers({
  "x-trouteai-route-class": "MANAGEMENT",
  "x-trouteai-auth-kind": "management_key",
  "x-trouteai-auth-id": "tok_1",
  "x-trouteai-auth-label": "access-token:read",
  "x-trouteai-auth-scopes": " manage, ,read ",
});
const subject = readSubjectFromHeaders(stamped);
check(
  "the subject is read with its scopes trimmed",
  subject.kind === "management_key" &&
    subject.id === "tok_1" &&
    JSON.stringify(subject.scopes) === '["manage","read"]'
);
check("no headers: anonymous", readSubjectFromHeaders(new Headers()).kind === "anonymous");
const assertCode = (headers: Headers, expected: "PUBLIC" | "MANAGEMENT" | "CLIENT_API") => {
  try {
    assertAuth({ headers }, expected);
    return "ok";
  } catch (error) {
    return error instanceof AuthzAssertionError ? `${error.status} ${error.code}` : "other";
  }
};
check("assertAuth: a stamped request passes", assertCode(stamped, "MANAGEMENT") === "ok");
check(
  "assertAuth: a request the pipeline did not see is refused",
  assertCode(new Headers(), "MANAGEMENT") === "500 AUTHZ_NOT_INITIALIZED"
);
check(
  "assertAuth: another route class is refused",
  assertCode(stamped, "CLIENT_API") === "500 AUTHZ_ROUTE_CLASS_MISMATCH"
);
check(
  "assertAuth: anonymous on a management route is 401",
  assertCode(new Headers({ "x-trouteai-route-class": "MANAGEMENT" }), "MANAGEMENT") ===
    "401 AUTHZ_UNAUTHENTICATED"
);
const { AUTHZ_TRUSTED_HEADERS } = await import("../../src/server/authz/headers.ts");
check(
  "the pipeline strips every header assertAuth reads",
  [...stamped.keys()].every((name) => AUTHZ_TRUSTED_HEADERS.includes(name))
);

// ── Outbound guard of request-built URLs ─────────────────────────────────
const policy = await import("../../src/shared/network/outboundUrlGuardPolicy.ts");
const nodes = await import("../../src/shared/network/providerNodeHost.ts");
check("outbound default is public-only", policy.getProviderOutboundGuard() === "public-only");
check(
  "local-first still lets the owner's LAN node be validated",
  policy.getProviderValidationGuard() === "block-metadata"
);
check(
  "a LAN provider node may be routed to (as it may be created)",
  nodes.isRemoteNodeHostAllowedByPolicy("http://192.168.1.20:11434/v1")
);
check(
  "a metadata address is never a node",
  !nodes.isRemoteNodeHostAllowedByPolicy("http://169.254.169.254/latest")
);
const { fetchRemoteImage } = await import("@trouteai/open-sse/utils/remoteMediaFetch.ts");
for (const url of [
  "http://127.0.0.1:20299/a.png",
  "http://[::1]:20299/a.png",
  "http://10.1.2.3/a.png",
  "http://169.254.169.254/a.png",
  "http://0x7f000001/a.png",
]) {
  let called = false;
  let refusedImage = false;
  try {
    await fetchRemoteImage(url, {
      fetchImpl: (async () => {
        called = true;
        return new Response("x");
      }) as typeof fetch,
    });
  } catch {
    refusedImage = true;
  }
  check(`a request image at ${url} is refused before any connection`, refusedImage && !called);
}
process.env.TROUTEAI_ALLOW_PRIVATE_PROVIDER_URLS = "true";
check("the private switch turns the outbound guard off", policy.getProviderOutboundGuard() === "none");
delete process.env.TROUTEAI_ALLOW_PRIVATE_PROVIDER_URLS;
process.env.TROUTEAI_ALLOW_LOCAL_PROVIDER_URLS = "false";
check(
  "local-first off: a LAN node is refused",
  !nodes.isRemoteNodeHostAllowedByPolicy("http://192.168.1.20:11434/v1")
);
delete process.env.TROUTEAI_ALLOW_LOCAL_PROVIDER_URLS;

// ── Keyless switch, seeded at boot ───────────────────────────────────────
const bootSource = fs.readFileSync("src/instrumentation-node.ts", "utf8");
const seedAt = bootSource.indexOf("seedEnabledNoAuthProvidersFromCombos()");
const passwordAt = bootSource.indexOf("await ensureInitialAdminPassword();");
check("boot seeds the keyless switch", seedAt > 0);
check("the seed runs after the database and the admin password", passwordAt > 0 && seedAt > passwordAt);
check(
  "a failing seed never fails the start",
  /try \{\s*const \{ seedEnabledNoAuthProvidersFromCombos \}[\s\S]{0,400}?\} catch \{/.test(bootSource)
);
const { createCombo } = await import("../../src/lib/db/combos.ts");
const { getSettings, updateSettings } = await import("../../src/lib/db/settings.ts");
const { seedEnabledNoAuthProvidersFromCombos } =
  await import("../../src/sse/services/noAuthProviderSettings.ts");
await createCombo({ name: "check-keyless", models: ["dva/some-model", "openai/gpt-4.1"] } as never);
await createCombo({ name: "check-plain", models: [{ model: "noprefix" }, 42] } as never);
const seeded = await seedEnabledNoAuthProvidersFromCombos();
const saved = ((await getSettings()) as { enabledNoAuthProviders?: unknown }).enabledNoAuthProviders;
check(
  "a keyless provider an existing combo names (by alias) is switched on",
  Array.isArray(seeded) && seeded.includes("devin-cli-agentic") && Array.isArray(saved),
  JSON.stringify(seeded)
);
check("a keyed provider is not switched on", !(seeded || []).includes("openai"));
check("the seed runs once", (await seedEnabledNoAuthProvidersFromCombos()) === null);
await updateSettings({ enabledNoAuthProviders: [] });
check("an owner's empty list is kept", (await seedEnabledNoAuthProvidersFromCombos()) === null);

say(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
