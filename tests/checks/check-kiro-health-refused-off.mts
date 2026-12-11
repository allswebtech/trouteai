// The background token check renews a Kiro account whose access token has run out, and Kiro's
// sign-in service refuses the refresh token as dead (InvalidGrantException, ExpiredTokenException,
// invalid_grant), or an organisation's sign-in refuses the client (invalid_client): the account
// needs a new sign-in, so the check switches it off at once, as a request does and as 1.1.13 did. Before, it stayed on with "expired" and its refresh token dropped, and the
// credential sweep's Kiro test (it checks only the token's expiry) turned that into a 30-second
// "error", so after every cooldown a user request went to the dead account. The same for Amazon Q
// (same sign-in). Kept: a refresh token that a parallel refresh or a new sign-in replaced
// meanwhile, and a refresh that only failed this time, leave the account on. In-process, fetch
// replaced, no network. Run from the repository root:
//   sh tests/checks/run.sh check-kiro-health-refused-off.mts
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
const { sweep } = await import("../../src/lib/credentialHealth/scheduler.ts");
const { testSingleConnection } = await import("../../src/app/api/providers/[id]/test/route.ts");
const { getProviderCredentials } = await import("../../src/sse/services/auth.ts");

type Row = Record<string, any> | null;
const read = async (id: string) => (await getProviderConnectionById(id)) as Row;
const state = (row: Row) =>
  `isActive=${String(row?.isActive)} testStatus=${String(row?.testStatus)}` +
  ` rateLimitedUntil=${String(row?.rateLimitedUntil ?? "-")}`;

// Kiro's sign-in services (its own, and AWS IAM Identity Center / Builder ID), set AFTER the
// imports: open-sse/utils/proxyFetch.ts replaces the global fetch when it loads. Each refresh
// token gets its own answer; a hook runs while the refresh is in flight.
type Answer = { status: number; body: unknown; during?: () => Promise<unknown> };
const answers = new Map<string, Answer>();
const refreshCalls: Record<string, number> = {};
const unknownCalls: string[] = [];
globalThis.fetch = (async (input: unknown, init: { body?: unknown } = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  let refreshToken = "";
  try {
    refreshToken = String(JSON.parse(String(init.body ?? "{}"))?.refreshToken ?? "");
  } catch {
    // an organisation's sign-in: a form body
    refreshToken = new URLSearchParams(String(init.body ?? "")).get("refresh_token") ?? "";
  }
  const answer = answers.get(refreshToken);
  if (!answer) {
    unknownCalls.push(new URL(url).host);
    return new Response("not found", { status: 404 });
  }
  refreshCalls[refreshToken] = (refreshCalls[refreshToken] || 0) + 1;
  if (answer.during) await answer.during();
  return new Response(JSON.stringify(answer.body), {
    status: answer.status,
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;

// An account that is on and whose access token ran out a minute ago, so the check renews it.
let n = 0;
async function account(provider: string, signIn: Record<string, unknown>, answer: Answer) {
  n++;
  const refreshToken = `refresh-${n}`;
  answers.set(refreshToken, answer);
  const past = new Date(Date.now() - 60_000).toISOString();
  const created = (await createProviderConnection({
    provider,
    authType: "oauth",
    name: `${provider}-${n}`,
    accessToken: `access-${n}`,
    refreshToken,
    expiresAt: past,
    tokenExpiresAt: past,
    providerSpecificData: { region: "us-east-1", ...signIn },
    testStatus: "active",
    isActive: true,
  })) as { id: string };
  return { id: created.id, refreshToken };
}
const refused = (code: string) => ({ status: 400, body: { __type: code, message: "refused" } });
const social = { authMethod: "social" };
const identityCenter = { authMethod: "idc", clientId: "client-a", clientSecret: "secret-a" };
const builderId = { authMethod: "builder-id", clientId: "client-b", clientSecret: "secret-b" };
// An organisation's sign-in (Microsoft Entra): a plain OAuth answer, as 1.1.13 read it.
const organisation = {
  authMethod: "external_idp",
  clientId: "client-org",
  tokenEndpoint: "https://login.microsoftonline.com/tenant-a/oauth2/v2.0/token",
  scopes: "api://client-org/codewhisperer:conversations offline_access",
};
const refusedByOrganisation = (code: string) => ({ status: 400, body: { error: code } });

// 1. Refused as dead: switched off and expired at the first refusal.
const dead: Array<{
  label: string;
  provider: string;
  signIn: Record<string, unknown>;
  code: string;
  answer?: Answer;
}> = [
  { label: "Kiro social sign-in", provider: "kiro", signIn: social, code: "invalid_grant" },
  {
    label: "Kiro IAM Identity Center",
    provider: "kiro",
    signIn: identityCenter,
    code: "InvalidGrantException",
  },
  { label: "Kiro Builder ID", provider: "kiro", signIn: builderId, code: "ExpiredTokenException" },
  {
    label: "Kiro organisation sign-in",
    provider: "kiro",
    signIn: organisation,
    code: "invalid_client",
    answer: refusedByOrganisation("invalid_client"),
  },
  {
    label: "Amazon Q IAM Identity Center",
    provider: "amazon-q",
    signIn: identityCenter,
    code: "InvalidGrantException",
  },
];
const deadIds: Array<{ label: string; provider: string; id: string }> = [];
for (const c of dead) {
  const a = await account(c.provider, c.signIn, c.answer ?? refused(c.code));
  await checkConnection(await read(a.id));
  const row = await read(a.id);
  check(
    `${c.label} (${c.code}): the background check switches the account off and marks it expired`,
    refreshCalls[a.refreshToken] === 1 && row?.isActive === false && row?.testStatus === "expired",
    `${refreshCalls[a.refreshToken] ?? 0} refreshes, ${state(row)}`
  );
  deadIds.push({ label: `${c.label} (${c.code})`, provider: c.provider, id: a.id });
}

// 2. The credential sweep and the dashboard's Test do not bring them back, and once a cooldown
//    the sweep could have set is over (cleared here, as 31 s later), no request is sent to them.
await sweep();
for (const d of deadIds) {
  const row = await read(d.id);
  check(
    `${d.label}: still off and expired after the credential sweep`,
    row?.isActive === false && row?.testStatus === "expired",
    state(row)
  );
}
for (const d of deadIds) await updateProviderConnection(d.id, { rateLimitedUntil: null });
for (const provider of ["kiro", "amazon-q"]) {
  const picked = (await getProviderCredentials(provider)) as Record<string, unknown> | null;
  const pickedId = typeof picked?.connectionId === "string" ? picked.connectionId : null;
  check(
    `${provider}: no refused account is picked for a request after the sweep`,
    !deadIds.some((d) => d.id === pickedId),
    `picked=${String(pickedId)}`
  );
}
await testSingleConnection(deadIds[0].id);
{
  const row = await read(deadIds[0].id);
  check(
    "Kiro: a Test of the refused account keeps it off and expired",
    row?.isActive === false && row?.testStatus === "expired",
    state(row)
  );
}

// 3. The refresh token was replaced while the refused refresh was in flight (a parallel refresh
//    or a new sign-in): the account stays on with the new token.
{
  const replacement = "refresh-" + "from-new-sign-in";
  let id = "";
  const a = await account("kiro", social, {
    ...refused("invalid_grant"),
    during: () =>
      updateProviderConnection(id, {
        refreshToken: replacement,
        accessToken: "access-" + "from-new-sign-in",
        expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      }),
  });
  id = a.id;
  await checkConnection(await read(id));
  const row = await read(id);
  check(
    "Kiro: a refusal of a token that was replaced meanwhile leaves the account on with the new token",
    row?.isActive === true && row?.refreshToken === replacement && row?.testStatus === "active",
    state(row)
  );
}

// 4. The refresh only failed this time (Kiro's sign-in service is down): the account stays on.
{
  const a = await account("kiro", social, { status: 503, body: { message: "unavailable" } });
  await checkConnection(await read(a.id));
  const row = await read(a.id);
  check(
    "Kiro: a refresh that only failed this time leaves the account on",
    (refreshCalls[a.refreshToken] ?? 0) >= 1 &&
      row?.isActive === true &&
      row?.testStatus !== "expired",
    `${refreshCalls[a.refreshToken] ?? 0} refreshes, ${state(row)}`
  );
}

check(
  "nothing was sent anywhere but the fake sign-in services",
  unknownCalls.length === 0,
  unknownCalls.join(" ")
);

process.exit(failed ? 1 : 0);
