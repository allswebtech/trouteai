// The background token check retries a GitHub connection that is parked as expired with
// "no_refresh_token" but holds a refresh token: the self-heal the terminal-status exception at
// the top of checkConnection exists for. The retry must reach the token endpoint, and a failed
// retry must finish its bookkeeping instead of throwing. In-process, fetch replaced, no network.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-health-expired.mts
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { createProviderConnection, updateProviderConnection, getProviderConnectionById } =
  await import("../../src/lib/db/providers.ts");
const { checkConnection } = await import("../../src/lib/tokenHealthCheck.ts");

// The fake GitHub goes in AFTER the imports: open-sse/utils/proxyFetch.ts replaces the global
// fetch when it loads and its direct path calls undici itself, so a fake set earlier is bypassed
// and the request leaves the machine. The token endpoint answers per refresh token, the Copilot
// endpoint always works.
const tokenCalls: string[] = [];
const goodRefresh = "refresh-" + "good-value";
const badRefresh = "refresh-" + "bad-value";
const fakeFetch = (async (input: unknown, init: { body?: unknown } = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.includes("github.com/login/oauth/access_token")) {
    const body = String(init.body ?? "");
    tokenCalls.push(body);
    if (body.includes(goodRefresh)) {
      return new Response(
        JSON.stringify({
          access_token: "access-" + "new-value",
          refresh_token: "refresh-" + "next-value",
          expires_in: 28800,
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response("upstream down", { status: 503 });
  }
  if (url.includes("copilot_internal/v2/token")) {
    return new Response(
      JSON.stringify({
        token: "copilot-" + "value",
        expires_at: Math.floor(Date.now() / 1000) + 1800,
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }
  return new Response("not found", { status: 404 });
}) as typeof fetch;
globalThis.fetch = fakeFetch;

const past = new Date(Date.now() - 60_000).toISOString();
async function parkedGithub(email: string, refreshToken: string) {
  const created = (await createProviderConnection({
    provider: "github",
    authType: "oauth",
    name: email,
    email,
    accessToken: "access-" + "old-value",
    refreshToken,
    expiresAt: past,
    tokenExpiresAt: past,
    isActive: true,
  })) as { id: string };
  await updateProviderConnection(created.id, {
    testStatus: "expired",
    errorCode: "no_refresh_token",
    lastError: "No refresh token available",
  });
  return created.id;
}

// Case 1: the refresh works, the connection is active again.
{
  const id = await parkedGithub("alpha@example.com", goodRefresh);
  const conn = await getProviderConnectionById(id);
  let thrown = "";
  try {
    await checkConnection(conn);
  } catch (err) {
    thrown = (err as Error)?.message || String(err);
  }
  const after = (await getProviderConnectionById(id)) as Record<string, unknown>;
  check(
    "an expired GitHub connection with a refresh token is checked without an error",
    !thrown,
    thrown
  );
  check(
    "the check sends one refresh to the GitHub token endpoint",
    tokenCalls.filter((b) => b.includes(goodRefresh)).length === 1,
    `${tokenCalls.length} calls`
  );
  check(
    "after a working refresh the connection is active with the new token",
    after?.testStatus === "active" && after?.accessToken === "access-" + "new-value",
    `testStatus=${String(after?.testStatus)}`
  );
}

// Case 2: the refresh fails, the connection stays expired and backs off; nothing throws.
{
  const id = await parkedGithub("shop@example.com", badRefresh);
  const conn = await getProviderConnectionById(id);
  let thrown = "";
  try {
    await checkConnection(conn);
  } catch (err) {
    thrown = (err as Error)?.message || String(err);
  }
  const after = (await getProviderConnectionById(id)) as Record<string, any>;
  check("a failed retry of an expired GitHub connection ends without an error", !thrown, thrown);
  check(
    "after a failed retry the connection stays expired and waits out a back-off",
    after?.testStatus === "expired" &&
      after?.providerSpecificData?.refreshCircuit?.streak === 1 &&
      typeof after?.providerSpecificData?.refreshCircuit?.until === "string",
    `testStatus=${String(after?.testStatus)} streak=${String(after?.providerSpecificData?.refreshCircuit?.streak)}`
  );
  const callsBefore = tokenCalls.length;
  await checkConnection(await getProviderConnectionById(id));
  check(
    "inside the back-off the next check sends no refresh",
    tokenCalls.length === callsBefore,
    `${tokenCalls.length - callsBefore} more calls`
  );
}

process.exit(failed ? 1 : 0);
