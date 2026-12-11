// Kiro answers 401 and its sign-in service then refuses the account's refresh token as dead
// (InvalidGrantException, ExpiredTokenException, invalid_grant), or an organisation's sign-in
// refuses the client (invalid_client): the account needs a new sign-in, so the request switches
// it off and marks it expired, as 1.1.13 did. Before, it stayed on with "expired", and the
// credential sweep's Kiro test (it checks only the token's expiry) put it back in rotation, where
// the next request met the 401 again. The same for Amazon Q (same sign-in).
// Kept: a refresh token that a parallel refresh or a new sign-in replaced meanwhile, and a
// refresh that only failed this time leave the account on. In-process, fetch
// replaced, the refresh replaced; no network. Run from the repository root:
//   sh tests/checks/run.sh check-kiro-refused-refresh-off.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const { getExecutor } = await import("../../open-sse/executors/index.ts");
const { createProviderConnection, getProviderConnectionById, updateProviderConnection } =
  await import("../../src/lib/db/providers.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const quiet = { info() {}, warn() {}, debug() {}, error() {} };

// The refresh each account gets, by connection id.
const refreshOf = new Map<string, () => Promise<unknown>>();
const refreshCalls: Record<string, number> = {};
for (const provider of ["kiro", "amazon-q"]) {
  const executor = (await getExecutor(provider)) as { refreshCredentials: unknown };
  executor.refreshCredentials = async (credentials: { connectionId?: string }) => {
    const id = String(credentials?.connectionId ?? "");
    refreshCalls[id] = (refreshCalls[id] || 0) + 1;
    return (await refreshOf.get(id)?.()) ?? null;
  };
}

// Kiro (and every other host) answers 401: the access token is no longer taken.
const realFetch = globalThis.fetch;
let upstreamCalls = 0;
globalThis.fetch = (async () => {
  upstreamCalls++;
  return new Response(
    JSON.stringify({ message: "The bearer token included in the request is invalid." }),
    { status: 401, headers: { "content-type": "application/json" } }
  );
}) as never;

let n = 0;
async function account(provider: string, authMethod: string) {
  n++;
  const created = (await createProviderConnection({
    provider,
    authType: "oauth",
    name: `${provider}-${n}`,
    accessToken: `fake-access-${n}`,
    refreshToken: `fake-refresh-${n}`,
    expiresAt: new Date(Date.now() + 50 * 60_000).toISOString(),
    providerSpecificData: { authMethod, region: "us-east-1" },
    testStatus: "active",
    isActive: true,
  })) as { id: string };
  return { id: created.id, refreshToken: `fake-refresh-${n}`, accessToken: `fake-access-${n}` };
}

async function ask(provider: string, a: Awaited<ReturnType<typeof account>>) {
  const result: any = await handleChatCore({
    body: {
      model: `${provider}/claude-sonnet-5`,
      stream: false,
      messages: [{ role: "user", content: "hi" }],
    },
    modelInfo: { provider, model: "claude-sonnet-5" },
    credentials: {
      connectionId: a.id,
      accessToken: a.accessToken,
      refreshToken: a.refreshToken,
      expiresAt: new Date(Date.now() + 50 * 60_000).toISOString(),
      providerSpecificData: { authMethod: "social", region: "us-east-1" },
    },
    log: quiet,
  } as never);
  return result?.status;
}
type Row = Record<string, unknown> | null;
const read = async (id: string) => (await getProviderConnectionById(id)) as Row;
const state = (row: Row) =>
  `isActive=${String(row?.isActive)} testStatus=${String(row?.testStatus)} lastError=${String(row?.lastError ?? "-")}`;
const refused = (code: string) => async () => ({ error: "unrecoverable_refresh_error", code });

try {
  // 1. Each dead-token answer of Kiro's sign-in services, and Amazon Q's. An organisation's
  //    sign-in that refuses the client (invalid_client) needs a new sign-in too, as in 1.1.13.
  for (const [provider, authMethod, code] of [
    ["kiro", "social", "invalid_grant"],
    ["kiro", "idc", "InvalidGrantException"],
    ["kiro", "builder-id", "ExpiredTokenException"],
    ["kiro", "external_idp", "invalid_client"],
    ["kiro", "external_idp", "invalid_grant"],
    ["amazon-q", "idc", "InvalidGrantException"],
  ] as const) {
    const a = await account(provider, authMethod);
    refreshOf.set(a.id, refused(code));
    const status = await ask(provider, a);
    const row = await read(a.id);
    check(
      `${provider} (${authMethod}): a refresh refused with ${code} switches the account off, expired`,
      (refreshCalls[a.id] || 0) >= 1 && row?.isActive === false && row?.testStatus === "expired",
      `refreshes=${refreshCalls[a.id] || 0} status=${status} ${state(row)}`
    );
  }

  // 2. A parallel refresh or a new sign-in replaced the refresh token while this one was refused:
  //    the account works with the new token and stays on.
  {
    const a = await account("kiro", "social");
    refreshOf.set(a.id, async () => {
      await updateProviderConnection(a.id, { refreshToken: "fake-refresh-newer" });
      return { error: "unrecoverable_refresh_error", code: "invalid_grant" };
    });
    await ask("kiro", a);
    const row = await read(a.id);
    check(
      "kiro: a refusal of a token that was replaced meanwhile leaves the account on",
      (refreshCalls[a.id] || 0) >= 1 && row?.isActive === true,
      state(row)
    );
  }

  // 3. A refresh that only failed this time: the account stays on, as before.
  for (const [label, answer] of [["a refresh that failed this time", async () => null]] as const) {
    const a = await account("kiro", "external_idp");
    refreshOf.set(a.id, answer);
    await ask("kiro", a);
    const row = await read(a.id);
    check(
      `kiro: ${label} leaves the account on`,
      (refreshCalls[a.id] || 0) >= 1 && row?.isActive === true,
      state(row)
    );
  }
} finally {
  globalThis.fetch = realFetch;
}
check("the stand-in Kiro was asked", upstreamCalls > 0, `${upstreamCalls} calls`);
process.stdout.write(
  failed ? `${failed} failed\n` : "kiro refused refresh switches off: all passed\n"
);
process.exit(failed ? 1 : 0);
