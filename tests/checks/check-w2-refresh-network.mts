// A token refresh that meets a network error (no route, a reset, a dead proxy) must end as a
// failed refresh (null), the way the Claude, Codex, Kiro and other providers end it. The
// background token check then records the failure and backs off (5 min, then longer) instead of
// trying again at every 60 s tick, and a request goes on with the token it has.
// Google (Gemini, Antigravity), GitHub and Qoder are checked here, with Claude and Codex as the
// known-good pattern. fetch is replaced after the imports and always fails, so nothing leaves
// this computer. A temporary data folder only. Run from the repository root:
//   sh tests/checks/run.sh check-w2-refresh-network.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
process.env.TROUTEAI_DISABLE_TOKEN_HEALTHCHECK = "1";
process.env.QODER_OAUTH_TOKEN_URL = "https://qoder.example/oauth/token";
process.env.QODER_OAUTH_CLIENT_ID = "example-client";
process.env.QODER_OAUTH_CLIENT_SECRET = "example-" + "client-value";

const { refreshGoogleToken } =
  await import("../../open-sse/services/tokenRefresh/providers/google.ts");
const { refreshGitHubToken } =
  await import("../../open-sse/services/tokenRefresh/providers/github.ts");
const { refreshQoderToken } =
  await import("../../open-sse/services/tokenRefresh/providers/qoder.ts");
const { refreshClaudeOAuthToken } =
  await import("../../open-sse/services/tokenRefresh/providers/claudeOAuth.ts");
const { refreshCodexToken } =
  await import("../../open-sse/services/tokenRefresh/providers/codex.ts");
const { createProviderConnection, getProviderConnectionById } =
  await import("../../src/lib/db/providers.ts");
const { checkConnection } = await import("../../src/lib/tokenHealthCheck.ts");
const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.ts");

// After the imports: proxyFetch replaces fetch when it loads.
let fetchCalls = 0;
globalThis.fetch = (async () => {
  fetchCalls++;
  throw new TypeError("fetch failed");
}) as typeof fetch;

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
}

async function outcome(fn: () => Promise<unknown>): Promise<string> {
  try {
    const value = await fn();
    return value === null ? "null" : `value ${JSON.stringify(value)}`;
  } catch (err) {
    return `threw ${(err as Error)?.message}`;
  }
}

const refreshValue = "example-" + "refresh-value";
const cases: Array<[string, () => Promise<unknown>]> = [
  ["Claude", () => refreshClaudeOAuthToken(refreshValue, null)],
  ["Codex", () => refreshCodexToken(refreshValue, null)],
  ["Google", () => refreshGoogleToken(refreshValue, "example-client", "example-value", null)],
  ["GitHub", () => refreshGitHubToken(refreshValue, null)],
  ["Qoder", () => refreshQoderToken(refreshValue, null)],
];
for (const [name, fn] of cases) {
  const got = await outcome(fn);
  check(`${name} refresh on a network error ends as a failed refresh`, got === "null", got);
}

// The background token check: a Gemini account whose token ends in one minute.
const soon = new Date(Date.now() + 60_000).toISOString();
const conn = await createProviderConnection({
  provider: "gemini",
  authType: "oauth",
  name: "alpha",
  accessToken: "example-" + "access-value",
  refreshToken: refreshValue,
  expiresAt: soon,
  isActive: true,
  testStatus: "active",
});
const before = fetchCalls;
const first = await outcome(() => checkConnection(conn));
check("the token check ends without an error", !first.startsWith("threw"), first);
const after = (await getProviderConnectionById(conn.id as string)) as Record<string, unknown> & {
  providerSpecificData?: { refreshCircuit?: { until?: string; streak?: number } };
};
const until = after?.providerSpecificData?.refreshCircuit?.until;
check(
  "the failed refresh starts a back-off",
  typeof until === "string" && new Date(until).getTime() > Date.now(),
  `refreshCircuit ${JSON.stringify(after?.providerSpecificData?.refreshCircuit ?? null)}`
);
check(
  "the failed refresh is recorded on the account",
  after?.lastErrorType === "token_refresh_failed",
  `lastErrorType ${String(after?.lastErrorType)}`
);
check("the account stays active", after?.testStatus === "active", String(after?.testStatus));

const midway = fetchCalls;
await outcome(() => checkConnection(after));
check(
  "the next tick waits out the back-off",
  fetchCalls === midway && midway > before,
  `calls first ${midway - before}, next ${fetchCalls - midway}`
);

// A request whose token ends soon goes on with the token it has.
const request = await outcome(() =>
  checkAndRefreshToken("gemini", {
    connectionId: conn.id,
    accessToken: "example-" + "access-value",
    refreshToken: refreshValue,
    expiresAt: soon,
  })
);
check(
  "a request keeps its token when the refresh fails",
  request.startsWith("value") && request.includes("example-access-value"),
  request.slice(0, 120)
);

process.exit(failed > 0 ? 1 : 0);
