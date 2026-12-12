// Parallel token refreshes of one Kiro account make one call to Kiro's sign-in service. Every
// request that meets Kiro's 401 asks the Kiro executor for a refresh. Before, each of them posted
// the same one-time refresh token at once: one got the new token, the others got invalid_grant,
// and their clients saw a 401. Now the refresh goes through the per-connection mutex and Kiro's
// one-at-a-time lane, and inside the lane a token another request already rotated, or one the
// account already holds, is taken as it is, with no second call. Checked for Kiro's own sign-in
// and for IAM Identity Center, for a refused token, and for a caller that already holds Kiro's
// lane (the usage refresh): it never waits for a refresh queued behind itself.
// Fake tokens, a temporary data folder, fetch replaced (no network). Run from the repository root:
//   sh tests/checks/run.sh check-kiro-refresh-parallel.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
process.env.TROUTEAI_DISABLE_TOKEN_HEALTHCHECK = "1";
// No settle gap between two queued Kiro refreshes: the order is the same, the check is faster.
process.env.CODEX_REFRESH_SPACING_MS = "0";

const { getExecutor } = await import("../../open-sse/executors/index.ts");
const { serializeRefresh, setRefreshLaneMaxMsForTest } =
  await import("../../open-sse/services/refreshSerializer.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");

// The refresh timers do not keep a process alive; this does, so a stalled refresh ends as a FAIL
// (after the lane bound) instead of an early exit.
const keepAlive = setInterval(() => {}, 1000);
const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail ? `  (${detail})` : ""}`);
};

// Kiro's sign-in services: a refresh token works once and rotates (as AWS's do); a used one or
// one with "-refused" gets invalid_grant. Each answer comes after 200 ms, so overlapping
// refreshes show.
type Call = { kind: string; token: string; start: number; end: number; status: number };
const calls: Call[] = [];
const used = new Set<string>();
let rotation = 0;
// After the imports: proxyFetch replaces fetch when it loads.
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  const body = JSON.parse(String(init?.body || "{}")) as { refreshToken?: string };
  const call: Call = {
    kind: /\/\/oidc\./.test(url) ? "oidc" : "social",
    token: String(body.refreshToken || ""),
    start: Date.now(),
    end: 0,
    status: 0,
  };
  calls.push(call);
  await new Promise((r) => setTimeout(r, 200));
  const refused = !call.token || call.token.includes("-refused") || used.has(call.token);
  used.add(call.token);
  const n = ++rotation;
  call.status = refused ? 400 : 200;
  call.end = Date.now();
  const json = refused
    ? { error: "invalid_grant", error_description: "Invalid refresh token provided" }
    : {
        accessToken: `${call.token.replace("refresh", "access")}-r${n}`,
        refreshToken: `${call.token}-r${n}`,
        expiresIn: 3600,
      };
  return new Response(JSON.stringify(json), {
    status: call.status,
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;

type Result = { accessToken?: string; refreshToken?: string; error?: string } | null;
const kiro = (await getExecutor("kiro")) as unknown as {
  refreshCredentials: (credentials: Record<string, unknown>, log: null) => Promise<Result>;
};

const social = { authMethod: "social", region: "us-east-1" };
const idc = {
  authMethod: "idc",
  region: "us-east-1",
  clientId: "fake-client",
  clientSecret: "fake-client-secret",
};
const HOUR = 60 * 60 * 1000;
// An account as stored, and the credentials a request holds for it (its own copy).
async function account(name: string, data: Record<string, unknown>, stored: string) {
  const c = (await createProviderConnection({
    provider: "kiro",
    authType: "oauth",
    name,
    accessToken: stored.replace("refresh", "access"),
    refreshToken: stored,
    expiresAt: new Date(Date.now() + HOUR).toISOString(),
    providerSpecificData: { ...data },
    testStatus: "active",
    isActive: true,
  })) as { id: string };
  return (refreshToken: string) => ({
    connectionId: c.id,
    accessToken: `${refreshToken.replace("refresh", "access")}-dead`,
    refreshToken,
    expiresAt: new Date(Date.now() + 50 * 60 * 1000).toISOString(),
    providerSpecificData: { ...data },
  });
}
const since = (mark: number) => calls.slice(mark);
const show = (list: Call[]) => list.map((c) => `${c.kind} ${c.token} ${c.status}`).join(" | ");

try {
  // 1. Six requests of each account meet a 401 at once, both accounts at the same time.
  const socialCreds = await account("par-social", social, "fake-refresh-social");
  const idcCreds = await account("par-idc", idc, "fake-refresh-idc");
  let mark = calls.length;
  const six = (creds: Record<string, unknown>) =>
    Array.from({ length: 6 }, () => kiro.refreshCredentials({ ...creds }, null));
  const results = await Promise.all([
    ...six(socialCreds("fake-refresh-social")),
    ...six(idcCreds("fake-refresh-idc")),
  ]);
  const burst = since(mark);
  for (const [name, kind, list] of [
    ["Kiro sign-in", "social", results.slice(0, 6)],
    ["IAM Identity Center", "oidc", results.slice(6)],
  ] as const) {
    const mine = burst.filter((c) => c.kind === kind);
    check(
      `${name}: six parallel refreshes of one account make one call`,
      mine.length === 1,
      show(mine)
    );
    const rotated = mine[0]?.status === 200 ? `${mine[0].token}-r` : "none";
    check(
      `${name}: all six get the new token`,
      list.every((r) => r?.refreshToken?.startsWith(rotated) && r.accessToken?.includes("access")),
      JSON.stringify(list.map((r) => r?.refreshToken ?? r?.error ?? null))
    );
  }
  const [a, b] = [...burst].sort((x, y) => x.start - y.start);
  check(
    "the two accounts' refreshes ran one after the other, never at once",
    burst.length === 2 && b.start >= a.end,
    show(burst)
  );

  // 2. A request that still holds the old refresh token after the rotation: no second call.
  mark = calls.length;
  const late = await kiro.refreshCredentials(socialCreds("fake-refresh-social"), null);
  check(
    "a later request with the rotated-away token: no call, the new token",
    since(mark).length === 0 && !!late?.refreshToken?.startsWith("fake-refresh-social-r"),
    `${show(since(mark))} ${JSON.stringify(late)}`
  );

  // 3. The account already holds a newer token than the request (another process or a restart
  // rotated it): the stored one is taken, no call.
  const storedCreds = await account("par-stored", idc, "fake-refresh-stored-r90");
  mark = calls.length;
  const stored = await kiro.refreshCredentials(storedCreds("fake-refresh-stored"), null);
  check(
    "the account holds a newer token than the request: the stored one, no call",
    since(mark).length === 0 &&
      stored?.refreshToken === "fake-refresh-stored-r90" &&
      stored?.accessToken === "fake-access-stored-r90",
    `${show(since(mark))} ${JSON.stringify(stored)}`
  );

  // 4. A refused refresh token, six requests at once: one call, and all six get the refusal (so
  // none of them retries it).
  const refusedCreds = await account("par-refused", social, "fake-refresh-x-refused");
  mark = calls.length;
  const refusals = await Promise.all(six(refusedCreds("fake-refresh-x-refused")));
  check(
    "a refused token, six requests at once: one call, six refusals",
    since(mark).length === 1 && refusals.every((r) => r?.error === "unrecoverable_refresh_error"),
    `${show(since(mark))} ${JSON.stringify(refusals)}`
  );

  // 5. A caller that holds Kiro's lane (the usage refresh) while a request's refresh of the same
  // account waits behind it: the holder refreshes at once, the request then takes the rotated
  // token, one call. Joining the waiting refresh would stall the holder until the lane bound.
  setRefreshLaneMaxMsForTest(3000);
  const heldCreds = await account("par-held", social, "fake-refresh-held");
  mark = calls.length;
  let releaseBlocker!: () => void;
  const blocked = new Promise<void>((r) => (releaseBlocker = r));
  const blocker = serializeRefresh("kiro", () => blocked);
  await new Promise((r) => setTimeout(r, 20));
  const holder = serializeRefresh("kiro", async () => {
    const at = Date.now();
    const r = await kiro.refreshCredentials(heldCreds("fake-refresh-held"), null);
    return { r, ms: Date.now() - at };
  });
  await new Promise((r) => setTimeout(r, 20));
  const request = kiro.refreshCredentials(heldCreds("fake-refresh-held"), null);
  await new Promise((r) => setTimeout(r, 20));
  releaseBlocker();
  await blocker;
  const held = await holder;
  const req = await request;
  setRefreshLaneMaxMsForTest(null);
  check(
    "the lane holder refreshes at once, without waiting for the lane bound",
    !!held?.r?.refreshToken?.startsWith("fake-refresh-held-r") && held.ms < 2000,
    JSON.stringify(held)
  );
  check(
    "the request behind it takes the rotated token: one call in all",
    since(mark).length === 1 && req?.refreshToken === held?.r?.refreshToken,
    `${show(since(mark))} ${JSON.stringify(req)}`
  );

  // 6. An API-key account has nothing to refresh.
  mark = calls.length;
  const key = await kiro.refreshCredentials(
    { apiKey: "fake-key", providerSpecificData: { authMethod: "api_key" } },
    null
  );
  check(
    "an API-key account: nothing to refresh, no call",
    key === null && since(mark).length === 0
  );
} catch (e) {
  failed++;
  write(`FAIL  ${e instanceof Error ? e.stack || e.message : String(e)}`);
}
clearInterval(keepAlive);
write(failed ? `${failed} FAILED` : "all passed");
process.exit(failed ? 1 : 0);
