// The security rules kept through the 1.2.0 port, each with its edge cases:
// - the proxy runs the authz pipeline for every spelling the rewrites accept (any letter case of
//   the client aliases), for the public pages that need its header strip, and never for removed
//   agent-protocol paths;
// - a dashboard session is only an HS256 token with `authenticated: true` (another token signed
//   with the same secret is refused), bound to its passkey when it names one;
// - the trusted locality of a direct caller needs a loopback Host as well as a loopback socket;
// - a guarded outbound request to a host that does not resolve is refused (fail closed);
// - error texts lose labelled secrets (refresh_token, id_token, client_secret, api_key);
// - an error result asks for at most a minute on an outage (5xx), a limit keeps its full wait;
// - boot: the OpenRouter stats sync and the Arena ELO sync start only when turned on, the
//   context-window reconcile runs.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-security-port.mts
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { SignJWT } from "jose";

process.env.JWT_SECRET = "check-" + randomUUID();
delete process.env.TROUTEAI_PEER_STAMP_TOKEN;

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { isAuthzPipelinePath, isDashboardPagePath } =
  await import("../../src/server/security/proxyRoutes.ts");
const { classifyRoute } = await import("../../src/server/authz/classify.ts");

// ── Proxy paths ──────────────────────────────────────────────────────────
for (const path of [
  "/v1/chat/completions",
  "/V1/chat/completions",
  "/V1",
  "/v1beta/models",
  "/V1BETA/models",
  "/Chat/completions",
  "/RESPONSES",
  "/responses/abc",
  "/CODEX",
  "/Models",
  "/V1/models/gpt-4.1",
  "/api/settings",
  "/dashboard",
  "/connect/codex/token123",
  "/quota/claude",
  "/embed/quota",
  "/",
]) {
  check(`pipeline runs for ${path}`, isAuthzPipelinePath(path));
}
for (const path of [
  "/login",
  "/forgot-password",
  "/a2a",
  "/A2A/tasks",
  "/callback",
  "/healthz",
  "/v0/management/auth-files",
]) {
  check(`no pipeline for ${path}`, !isAuthzPipelinePath(path));
}
check("encoded alias path is matched too", isAuthzPipelinePath("/%56%31/chat/completions"));
for (const path of ["/dashboard/settings", "/home", "/quota/claude", "/connect/codex/t"]) {
  check(`nonce page: ${path}`, isDashboardPagePath(path));
}
for (const path of ["/embed/quota", "/api/settings", "/v1/models", "/"]) {
  check(`not a nonce page: ${path}`, !isDashboardPagePath(path));
}

// ── Classification ───────────────────────────────────────────────────────
const cls = (path: string, method = "GET") => classifyRoute(path, method).routeClass;
check("an upper-case client alias is CLIENT_API", cls("/V1/chat/completions", "POST") === "CLIENT_API");
check("/CODEX is CLIENT_API", cls("/CODEX", "POST") === "CLIENT_API");
check("an agent-protocol path is not a client route", cls("/a2a", "POST") === "MANAGEMENT");
check("the connect page is PUBLIC", cls("/connect/codex/abc") === "PUBLIC");
check("the self-service quota page is PUBLIC", cls("/quota/claude") === "PUBLIC");
check("the quota embed needs management auth", cls("/embed/quota") === "MANAGEMENT");
check(
  "the removed /v0/management alias is no client route",
  cls("/v0/management/auth-files") === "MANAGEMENT"
);
check("an unknown root path falls back to MANAGEMENT", cls("/whatever") === "MANAGEMENT");

// ── Dashboard sessions ───────────────────────────────────────────────────
const { signDashboardSession, verifyDashboardSession, isDashboardSessionTokenValid } =
  await import("../../src/server/auth/dashboardSession.ts");
const secret = new TextEncoder().encode(process.env.JWT_SECRET);

const session = await signDashboardSession();
check("a minted session verifies", await isDashboardSessionTokenValid(session));

const foreign = await new SignJWT({ iss: "trouteai", aud: "cursor-cli" })
  .setProtectedHeader({ alg: "HS256" })
  .setExpirationTime("1h")
  .sign(secret);
check(
  "a token without the session claim is not a session",
  !(await isDashboardSessionTokenValid(foreign))
);
const falseClaim = await new SignJWT({ authenticated: "true" })
  .setProtectedHeader({ alg: "HS256" })
  .setExpirationTime("1h")
  .sign(secret);
check("a string claim is not a session", !(await isDashboardSessionTokenValid(falseClaim)));
const otherAlg = await new SignJWT({ authenticated: true })
  .setProtectedHeader({ alg: "HS512" })
  .setExpirationTime("1h")
  .sign(secret);
check("an HS512 token is refused", !(await isDashboardSessionTokenValid(otherAlg)));
const unsigned = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(
  JSON.stringify({ authenticated: true, exp: Math.floor(Date.now() / 1000) + 600 })
).toString("base64url")}.`;
check("an unsigned token is refused", !(await isDashboardSessionTokenValid(unsigned)));
check("an empty token is refused", !(await isDashboardSessionTokenValid("")));
check("garbage is refused", !(await isDashboardSessionTokenValid("x".repeat(5000))));

const bound = await signDashboardSession({ passkeyId: "no-such-passkey" });
check("a session bound to a deleted passkey ends", !(await isDashboardSessionTokenValid(bound)));
const payload = await verifyDashboardSession(session).catch(() => null);
check("a password session names no passkey", payload !== null && payload.passkeyId === undefined);

// ── Trusted locality of a direct caller ──────────────────────────────────
const { getRequestPeerLocality, isAuthRequired } =
  await import("../../src/shared/utils/apiAuth.ts");
const direct = (ip: string, host: string, extra: Record<string, string> = {}) =>
  ({ headers: new Headers({ host, ...extra }), socket: { remoteAddress: ip } }) as never;
check("loopback socket and loopback Host is loopback", getRequestPeerLocality(direct("127.0.0.1", "localhost:20128")) === "loopback");
check(
  "loopback socket with a public Host is remote",
  getRequestPeerLocality(direct("127.0.0.1", "gw.example.test")) === "remote"
);
check(
  "loopback socket with a forwarding header is remote",
  getRequestPeerLocality(direct("127.0.0.1", "localhost", { "x-forwarded-for": "203.0.113.9" })) ===
    "remote"
);
check("a LAN socket is lan", getRequestPeerLocality(direct("192.168.1.20", "gw.lan")) === "lan");
check("a public socket is remote", getRequestPeerLocality(direct("203.0.113.9", "localhost")) === "remote");
check(
  "a client copy of the locality verdict is not trusted without the stamp token",
  getRequestPeerLocality({ headers: new Headers({ "x-trouteai-peer-locality": "loopback" }) } as never) ===
    "remote"
);
check(
  "with a password nobody passes without signing in",
  (await (async () => {
    process.env.INITIAL_PASSWORD = "check-pass";
    try {
      return await isAuthRequired(direct("127.0.0.1", "localhost"), { loopback: true });
    } finally {
      delete process.env.INITIAL_PASSWORD;
    }
  })()) === true
);

// ── Outbound requests ────────────────────────────────────────────────────
const { safeOutboundFetch } = await import("../../src/shared/network/safeOutboundFetch.ts");
const outcome = async (url: string, guard: "public-only" | "block-metadata") => {
  try {
    await safeOutboundFetch(url, {
      guard,
      retry: false,
      timeoutMs: 2000,
      dnsLookup: async (host: string) => {
        if (host === "nowhere.example") throw new Error("ENOTFOUND");
        if (host === "empty.example") return [];
        if (host === "meta.example") return [{ address: "169.254.169.254", family: 4 }];
        return [{ address: "10.0.0.7", family: 4 }];
      },
    });
    return "sent";
  } catch (error) {
    return String((error as { code?: string }).code || error);
  }
};
check("public-only: a host that does not resolve is refused", (await outcome("http://nowhere.example/", "public-only")) === "URL_GUARD_BLOCKED");
check("block-metadata: a host that does not resolve is refused", (await outcome("http://nowhere.example/", "block-metadata")) === "URL_GUARD_BLOCKED");
check("an empty answer is refused", (await outcome("http://empty.example/", "public-only")) === "URL_GUARD_BLOCKED");
check("public-only: a private answer is refused", (await outcome("http://lan.example/", "public-only")) === "URL_GUARD_BLOCKED");
check("block-metadata: a metadata answer is refused", (await outcome("http://meta.example/", "block-metadata")) === "URL_GUARD_BLOCKED");
check("a literal metadata address is refused", (await outcome("http://[::ffff:169.254.169.254]/", "block-metadata")) === "URL_GUARD_BLOCKED");

// ── Error texts ──────────────────────────────────────────────────────────
const { sanitizeErrorMessage } = await import("../../open-sse/utils/error.ts");
for (const label of ["refresh_token", "id_token", "client_secret", "api_key", "access_token"]) {
  const value = "S3cr3tValue" + label.length + "xyzXYZ0123456789";
  const text = sanitizeErrorMessage(`upstream said ${label}="${value}" and stopped`);
  check(`${label} is redacted from an error text`, !text.includes(value), text);
}
const stacked = sanitizeErrorMessage("boom\n    at fn (/srv/app/src/x.ts:1:2)");
check("a stack tail is not shown", !stacked.includes("/srv/app"), stacked);
check("a huge error text stays bounded", sanitizeErrorMessage("a".repeat(200_000)).length <= 8192);

// ── Retry-After of an error result ───────────────────────────────────────
const { createErrorResult } = await import("../../open-sse/utils/error.ts");
const retryAfter = (status: number, ms: number | null) =>
  createErrorResult(status, "x", ms).response.headers.get("retry-after");
check("an outage error asks for at most a minute", retryAfter(503, 3_600_000) === "60", String(retryAfter(503, 3_600_000)));
check("a 500 with a long hint is capped too", retryAfter(500, 7_200_000) === "60");
check("a short outage hint stays as it is", retryAfter(502, 1500) === "2");
check("a limit keeps its full wait", retryAfter(429, 3_600_000) === "3600");
check("no hint, no retry-after", retryAfter(503, null) === null && retryAfter(503, 0) === null);
check("a bad hint gives no retry-after", retryAfter(503, Number.NaN) === null && retryAfter(503, -5) === null);
check("the internal hint keeps its full length", createErrorResult(503, "x", 3_600_000).retryAfterMs === 3_600_000);

// ── Boot steps ───────────────────────────────────────────────────────────
const { OPTIONAL_BOOT_SUBSYSTEMS } = await import("../../src/instrumentation-node.ts");
const stats = OPTIONAL_BOOT_SUBSYSTEMS.find((s) => s.name === "openrouter-provider-stats");
check("the OpenRouter stats boot step exists", Boolean(stats));
for (const value of [undefined, "", "false", "1", "TRUE"]) {
  if (value === undefined) delete process.env.OPENROUTER_PROVIDER_STATS_ENABLED;
  else process.env.OPENROUTER_PROVIDER_STATS_ENABLED = value;
  const seen: string[] = [];
  const log = console.log;
  const warn = console.warn;
  console.log = console.warn = (...args: unknown[]) => void seen.push(args.join(" "));
  try {
    await stats?.start();
  } finally {
    console.log = log;
    console.warn = warn;
  }
  check(
    `the OpenRouter stats sync stays off with ${value === undefined ? "no setting" : JSON.stringify(value)}`,
    !seen.some((line) => line.includes("OpenRouter")),
    seen.join(" | ")
  );
}
delete process.env.OPENROUTER_PROVIDER_STATS_ENABLED;

// The Arena ELO sync: a boot step that starts its daily timer only with the flag on.
const arena = OPTIONAL_BOOT_SUBSYSTEMS.find((s) => s.name === "arena-elo-sync");
check("the Arena ELO sync boot step exists", Boolean(arena));
const { stopArenaEloSync } = await import("../../src/lib/arenaEloSync.ts");
const runArenaStep = async () => {
  const seen: string[] = [];
  const log = console.log;
  const warn = console.warn;
  console.log = console.warn = (...args: unknown[]) => void seen.push(args.join(" "));
  try {
    await arena?.start();
    stopArenaEloSync();
  } finally {
    console.log = log;
    console.warn = warn;
  }
  return seen;
};
for (const value of [undefined, "false", "0"]) {
  if (value === undefined) delete process.env.ARENA_ELO_SYNC_ENABLED;
  else process.env.ARENA_ELO_SYNC_ENABLED = value;
  const seen = await runArenaStep();
  check(
    `the Arena ELO sync starts no timer with ${value === undefined ? "no setting" : JSON.stringify(value)}`,
    !seen.some((line) => line.includes("Arena ELO sync initialized") || line.includes("Periodic sync stopped")),
    seen.join(" | ")
  );
}
process.env.ARENA_ELO_SYNC_ENABLED = "true";
const arenaOn = await runArenaStep();
check(
  "the Arena ELO sync starts its timer when turned on",
  arenaOn.some((line) => line.includes("[STARTUP] Arena ELO sync initialized")) &&
    arenaOn.some((line) => line.includes("Periodic sync stopped")),
  arenaOn.join(" | ")
);
delete process.env.ARENA_ELO_SYNC_ENABLED;
const { FEATURE_FLAG_DEFINITIONS } = await import("../../src/shared/constants/featureFlagDefinitions.ts");
const arenaFlag = FEATURE_FLAG_DEFINITIONS.find((d) => d.key === "ARENA_ELO_SYNC_ENABLED");
check(
  "the Arena ELO flag is off by default and says it needs a restart",
  arenaFlag?.defaultValue === "false" && arenaFlag?.requiresRestart === true
);
const bootSource = fs.readFileSync("src/instrumentation-node.ts", "utf8");
check(
  "boot starts the context-window reconcile",
  /import\("@\/lib\/contextWindowResolver"\)\s*\.then\(\(m\) => m\.startContextWindowReconcile\(\)\)/.test(bootSource)
);
check(
  "boot starts the webhook delivery worker, so deliveries queued before a restart are sent",
  /import\("@\/lib\/webhooks\/webhookQueue"\)\s*\.then\(\(\{ startWebhookDeliveryWorker \}\) => startWebhookDeliveryWorker\(\)\)/.test(
    bootSource
  )
);

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
