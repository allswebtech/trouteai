// A connection test (the background credential sweep, or Test in the dashboard) reads the
// account, waits for the provider, then writes its result. When a request bans, expires or
// switches the account off in that time, the ban stays: the test's passing result must not put
// the account back in rotation. Before the fix, a Kiro account banned by a 403 while the sweep
// tested it came back active, and a client whose accounts were all banned got the last 403
// instead of the 401 "every account is banned".
// The sweep's window starts earlier, when it lists the active accounts: a ban written after
// that list and before the test reads the account stays too (in the fake-Kiro smoke a request
// banned an account 21 ms before the sweep's test read it, and the test switched it back on).
// The rule is the same for every provider. A Kiro test makes no call (it checks the token's
// expiry), so its window is short (in the fake-Kiro smoke the sweep wrote 27 ms after the ban);
// a GitHub test calls the provider, so here a fake fetch holds that call and writes the
// request's ban while the test waits, every time. test-batch lists its accounts first too, so
// the same holds for it.
// A test that sends no request to the provider (Kiro's checks the token's expiry; an
// unsupported test) proves nothing about a ban: whoever starts it (Test, test-batch, the
// sweep), it never switches on, or clears, an account that is switched off, banned or switched
// off by the ban auto-disable. The operator's own switch turns such an account back on. A test
// that asked the provider and passed may clear a ban it started from, as before (case 8).
// In-process, no network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-connection-test-keeps-ban.mts
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { createProviderConnection, updateProviderConnection, getProviderConnectionById } =
  await import("../../src/lib/db/providers.ts");
const { writeTerminalStatus } = await import("../../src/shared/utils/terminalStatus.ts");
const { testSingleConnection } = await import("../../src/app/api/providers/[id]/test/route.ts");
const { sweep } = await import("../../src/lib/credentialHealth/scheduler.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const testBatchRoute = await import("../../src/app/api/providers/test-batch/route.ts");
const providerRoute = await import("../../src/app/api/providers/[id]/route.ts");
const { isBanDisabled } = await import("../../src/lib/providers/operatorDisable.ts");

type Row = Record<string, unknown> | null;
const read = async (id: string) => (await getProviderConnectionById(id)) as Row;
const state = (row: Row) =>
  `isActive=${String(row?.isActive)} testStatus=${String(row?.testStatus)} lastError=${String(row?.lastError ?? "-")}`;

// What a request writes when Kiro answers 403 (chatCore's ban), and an automated switch-off.
const ban = (id: string) =>
  writeTerminalStatus(
    id,
    {
      testStatus: "banned",
      isActive: false,
      lastError: "You do not have sufficient access to perform this action.",
      lastErrorType: "forbidden",
      errorCode: "403",
    },
    "production"
  );
const expire = (id: string) =>
  writeTerminalStatus(
    id,
    { testStatus: "expired", isActive: false, lastError: "Token expired", errorCode: "401" },
    "production"
  );
const switchOff = (id: string) => updateProviderConnection(id, { isActive: false });

// The fake GitHub: the test's probe of an account runs that account's hook (the request that
// lands while the test waits), then passes. Set AFTER the imports: open-sse/utils/proxyFetch.ts
// replaces the global fetch when it loads.
const duringProbe = new Map<string, () => Promise<unknown>>();
let probeCalls = 0;
const probeOrder: string[] = [];
const otherHosts: string[] = [];
globalThis.fetch = (async (input: unknown, init: { headers?: unknown } = {}) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.host !== "api.github.com") otherHosts.push(url.host);
  if (url.host === "api.github.com" && url.pathname === "/user") {
    probeCalls++;
    const auth = new Headers(init.headers as HeadersInit).get("authorization") ?? "";
    const token = auth.replace(/^Bearer /, "");
    probeOrder.push(token);
    const hook = duringProbe.get(token);
    if (hook) await hook();
    return new Response(JSON.stringify({ login: "someone" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  return new Response("not found", { status: 404 });
}) as typeof fetch;

// An active account whose connection test calls the provider.
let n = 0;
async function account(extra: Record<string, unknown> = {}) {
  n++;
  const token = `access-${n}`;
  const created = (await createProviderConnection({
    provider: "github",
    authType: "oauth",
    name: `account-${n}`,
    accessToken: token,
    testStatus: "active",
    isActive: true,
    ...extra,
  })) as { id: string };
  return { id: created.id, token };
}

// 1. The sweep itself, first while the database holds only these accounts. It lists six active
//    accounts and tests them five at a time. The first probe's request bans the other five, so
//    the sixth is banned after the list and before its test reads it, every time.
{
  const accounts = [];
  for (let i = 0; i < 6; i++) accounts.push(await account());
  const probed = new Set<string>();
  for (const a of accounts) {
    duringProbe.set(a.token, async () => {
      const targets = accounts.filter((other) => other.id !== a.id && !probed.has(other.id));
      probed.add(a.id);
      for (const other of targets) await ban(other.id);
    });
  }
  const callsBefore = probeCalls;
  await sweep();
  const order = probeOrder.slice(-6);
  const first = accounts.find((a) => a.token === order[0]);
  const last = accounts.find((a) => a.token === order[5]);
  check(
    "the sweep tested all six accounts, the sixth after its ban (the race this case sets up)",
    probeCalls - callsBefore === 6 && first !== undefined && last !== undefined,
    `probe calls=${probeCalls - callsBefore}`
  );
  const rows = await Promise.all(accounts.map((a) => read(a.id)));
  const lastRow = last ? rows[accounts.indexOf(last)] : null;
  check(
    "the account banned after the sweep listed it and before its test read it stays banned",
    lastRow?.isActive === false && lastRow?.testStatus === "banned",
    state(lastRow)
  );
  const bannedAll = rows.every((row, i) =>
    accounts[i] === first
      ? row?.isActive === true && row?.testStatus === "active"
      : row?.isActive === false && row?.testStatus === "banned"
  );
  check(
    "after the sweep only the account nobody banned is active",
    bannedAll,
    rows.map((row) => `${String(row?.isActive)}:${String(row?.testStatus)}`).join(" ")
  );
  for (const a of accounts) duringProbe.delete(a.token);
}

// 2. A background test told the state its caller listed: a ban written since then, already
//    there when the test reads the account, stays.
{
  const a = await account();
  await ban(a.id);
  const result = (await testSingleConnection(a.id, undefined, {
    background: true,
    healthAtStart: { testStatus: "active", isActive: true },
  })) as { valid?: boolean };
  const row = await read(a.id);
  check(
    "a ban written after the caller's list stays when the test passes",
    result.valid === true && row?.isActive === false && row?.testStatus === "banned",
    `valid=${String(result.valid)} ${state(row)}`
  );
}

// 3. The background sweep tests an account; a request bans it while the probe is in flight.
{
  const a = await account();
  duringProbe.set(a.token, () => ban(a.id));
  const result = (await testSingleConnection(a.id, undefined, { background: true })) as {
    valid?: boolean;
  };
  const row = await read(a.id);
  check(
    "the sweep's probe passed while a request banned the account (the race this check sets up)",
    result.valid === true && probeCalls >= 1,
    `valid=${String(result.valid)} probe calls=${probeCalls}`
  );
  check(
    "a ban written while the sweep tests the account stays: switched off, banned, the 403 kept",
    row?.isActive === false &&
      row?.testStatus === "banned" &&
      String(row?.lastError ?? "").includes("sufficient access"),
    state(row)
  );
  check(
    "the test still records that it ran",
    typeof row?.lastTested === "string",
    `lastTested=${String(row?.lastTested ?? "-")}`
  );
}

// 4. Test in the dashboard (not background), same race.
{
  const a = await account();
  duringProbe.set(a.token, () => ban(a.id));
  await testSingleConnection(a.id);
  const row = await read(a.id);
  check(
    "the same for a test from the dashboard: the ban written during it stays",
    row?.isActive === false && row?.testStatus === "banned",
    state(row)
  );
}

// 5. An expiry written during the test stays too.
{
  const a = await account();
  duringProbe.set(a.token, () => expire(a.id));
  await testSingleConnection(a.id, undefined, { background: true });
  const row = await read(a.id);
  check(
    "an expiry written while the test runs stays (switched off, expired)",
    row?.isActive === false && row?.testStatus === "expired",
    state(row)
  );
}

// 6. A switch-off without a terminal status, written during the test, stays.
{
  const a = await account();
  duringProbe.set(a.token, () => switchOff(a.id));
  await testSingleConnection(a.id, undefined, { background: true });
  const row = await read(a.id);
  check(
    "an account switched off while the test runs is not switched back on",
    row?.isActive === false,
    state(row)
  );
}

// 7. Nothing happens during the test: its passing result is written as before.
{
  const a = await account({
    testStatus: "unavailable",
    lastError: "an old 500",
    lastErrorType: "server_error",
    errorCode: 500,
  });
  await testSingleConnection(a.id, undefined, { background: true });
  const row = await read(a.id);
  check(
    "with nothing written during it, a passing test clears the old error as before",
    row?.isActive === true && row?.testStatus === "active" && !row?.lastError,
    state(row)
  );
}

// 8. An account already banned when the test starts: the test's result is the newer evidence,
//    so a passing test clears the ban (the dashboard's Test button), as before.
{
  const a = await account();
  await ban(a.id);
  await testSingleConnection(a.id);
  const row = await read(a.id);
  check(
    "an account banned before the test started is the test's to clear: a pass switches it on",
    row?.isActive === true && row?.testStatus === "active",
    state(row)
  );
}

// 9. The rule is read inside the write, from what the caller says the test started with.
{
  const a = await account();
  await ban(a.id);
  await updateProviderConnection(
    a.id,
    {
      testStatus: "active",
      isActive: true,
      lastError: null,
      lastTested: "2026-01-01T00:00:00.000Z",
    },
    { healthAtStart: { testStatus: " Active ", isActive: true } }
  );
  let row = await read(a.id);
  check(
    "a test result over a ban written since its start keeps the ban, writes the rest",
    row?.isActive === false &&
      row?.testStatus === "banned" &&
      row?.lastTested === "2026-01-01T00:00:00.000Z",
    state(row)
  );
  await updateProviderConnection(a.id, { testStatus: "active", isActive: true });
  row = await read(a.id);
  check(
    "a write that is not a test result (no start state) is written as asked",
    row?.isActive === true && row?.testStatus === "active",
    state(row)
  );
  await updateProviderConnection(a.id, { testStatus: "credits_exhausted" });
  await updateProviderConnection(
    a.id,
    { testStatus: "active", errorCode: null },
    { healthAtStart: { testStatus: "credits_exhausted", isActive: true } }
  );
  row = await read(a.id);
  check(
    "a terminal status the test already started from is the test's to change",
    row?.testStatus === "active",
    state(row)
  );
}

// The cases below call the dashboard's routes in-process, as the dashboard does.
await updateSettings({ requireLogin: false });
const batchTest = (body: Record<string, unknown>) =>
  testBatchRoute.POST(
    new Request("http://localhost/api/providers/test-batch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );
const operatorSwitch = (id: string, isActive: boolean) =>
  providerRoute.PUT(
    new Request(`http://localhost/api/providers/${id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ isActive }),
    }),
    { params: Promise.resolve({ id }) }
  );

// 10. test-batch lists the accounts, then tests them five at a time: a ban written after its
//     list and before an account's test reads it stays, in a provider's batch and in a batch of
//     chosen accounts alike (the GitHub test asks the provider, so its pass would clear it).
for (const mode of ["provider", "selected"] as const) {
  const accounts = [];
  for (let i = 0; i < 6; i++) accounts.push(await account());
  const probed = new Set<string>();
  for (const a of accounts) {
    duringProbe.set(a.token, async () => {
      const targets = accounts.filter((other) => other.id !== a.id && !probed.has(other.id));
      probed.add(a.id);
      for (const other of targets) await ban(other.id);
    });
  }
  const orderAt = probeOrder.length;
  const res = await batchTest(
    mode === "provider"
      ? { mode, providerId: "github" }
      : { mode, connectionIds: accounts.map((a) => a.id) }
  );
  const answer = (await res.json()) as { summary?: { total?: number } };
  const mine = new Set(accounts.map((a) => a.token));
  const first = accounts.find(
    (a) => a.token === probeOrder.slice(orderAt).find((t) => mine.has(t))
  );
  const rows = await Promise.all(accounts.map((a) => read(a.id)));
  check(
    `test-batch (${mode}): every account banned after the batch listed it stays banned`,
    res.status === 200 &&
      first !== undefined &&
      rows.every((row, i) =>
        accounts[i] === first
          ? row?.isActive === true && row?.testStatus === "active"
          : row?.isActive === false && row?.testStatus === "banned"
      ),
    `tested=${String(answer.summary?.total)} ` +
      rows.map((row) => `${String(row?.isActive)}:${String(row?.testStatus)}`).join(" ")
  );
  for (const a of accounts) duringProbe.delete(a.token);
}

// A Kiro account signed in with Kiro: its test checks the token's expiry and sends nothing to
// Kiro, so a pass says nothing about a ban (Kiro bans an account by answering 403 to requests).
async function kiroAccount(extra: Record<string, unknown> = {}) {
  n++;
  const created = (await createProviderConnection({
    provider: "kiro",
    authType: "oauth",
    name: `kiro-${n}`,
    accessToken: `kiro-access-${n}`,
    refreshToken: `kiro-refresh-${n}`,
    expiresAt: new Date(Date.now() + 50 * 60_000).toISOString(),
    providerSpecificData: { authMethod: "social", region: "us-east-1" },
    testStatus: "active",
    isActive: true,
    ...extra,
  })) as { id: string };
  return created.id;
}
const KIRO_HOST = /amazonaws\.com$|kiro\.dev$/;
const kiroCalls = () => otherHosts.filter((host) => KIRO_HOST.test(host)).length;
const kiroCallsBefore = kiroCalls();
const offAndBanned = (row: Row) => row?.isActive === false && row?.testStatus === "banned";

// 11. Kiro banned an account (403): the dashboard's Test leaves it switched off and banned.
{
  const id = await kiroAccount();
  await ban(id);
  const result = (await testSingleConnection(id)) as { valid?: boolean };
  const row = await read(id);
  check(
    "Kiro: Test on an account Kiro banned passes its expiry check, the account stays off and banned",
    result.valid === true &&
      offAndBanned(row) &&
      String(row?.lastError ?? "").includes("sufficient access"),
    `valid=${String(result.valid)} ${state(row)}`
  );
}

// 12. The same through test-batch with the account chosen (the only batch mode that lists
//     accounts that are off).
{
  const id = await kiroAccount();
  await ban(id);
  const res = await batchTest({ mode: "selected", connectionIds: [id] });
  const row = await read(id);
  check(
    "Kiro: test-batch of the chosen banned account leaves it off and banned",
    res.status === 200 && offAndBanned(row),
    `${res.status} ${state(row)}`
  );
}

// 13. Kiro refused the account's refresh token: switched off and expired. A Test keeps it so.
{
  const id = await kiroAccount();
  await expire(id);
  await testSingleConnection(id);
  const row = await read(id);
  check(
    "Kiro: Test on an account switched off for a refused refresh keeps it off and expired",
    row?.isActive === false && row?.testStatus === "expired",
    state(row)
  );
}

// 14. Switched off by the ban auto-disable (its marker): the opt-in retest of accounts the
//     gateway switched off calls the test this way; the account stays off, the marker stays.
{
  const id = await kiroAccount();
  await updateProviderConnection(
    id,
    { isActive: false, testStatus: "banned", lastError: "banned by 403" },
    { permanentBan: true }
  );
  await testSingleConnection(id, undefined, { activateUnverified: false });
  const row = await read(id);
  check(
    "Kiro: an account the ban auto-disable switched off stays off, banned, its marker kept",
    offAndBanned(row) && isBanDisabled(row ?? {}),
    `${state(row)} banDisabled=${String(isBanDisabled(row ?? {}))}`
  );
}

// 15. Banned but still switched on (a 403 recorded without the switch-off): the sweep, which
//     tests every account that is on, and a provider's test-batch leave the ban.
{
  const id = await kiroAccount();
  await writeTerminalStatus(
    id,
    { testStatus: "banned", lastError: "You do not have sufficient access.", errorCode: "403" },
    "production"
  );
  await sweep();
  let row = await read(id);
  check(
    "Kiro: the sweep leaves the ban of an account that is still on",
    row?.isActive === true && row?.testStatus === "banned" && typeof row?.lastTested === "string",
    state(row)
  );
  const res = await batchTest({ mode: "provider", providerId: "kiro" });
  row = await read(id);
  check(
    "Kiro: a provider's test-batch leaves that ban too",
    res.status === 200 && row?.isActive === true && row?.testStatus === "banned",
    `${res.status} ${state(row)}`
  );
}
check(
  "the Kiro tests above sent nothing to Kiro",
  kiroCalls() === kiroCallsBefore,
  otherHosts.join(" ")
);

// 16. The operator's own switch turns a banned account back on, ban cleared, and a Test after it
//     keeps it on.
{
  const id = await kiroAccount();
  await ban(id);
  const res = await operatorSwitch(id, true);
  let row = await read(id);
  check(
    "Kiro: the operator's switch turns a banned account on and clears the ban",
    res.status === 200 && row?.isActive === true && row?.testStatus === "active" && !row?.lastError,
    `${res.status} ${state(row)}`
  );
  await testSingleConnection(id);
  row = await read(id);
  check(
    "Kiro: a Test after the operator's switch keeps it on and active",
    row?.isActive === true && row?.testStatus === "active",
    state(row)
  );
  await operatorSwitch(id, false);
  await operatorSwitch(id, true);
  row = await read(id);
  check(
    "the operator's switch on an account that was not banned changes only the switch",
    row?.isActive === true && row?.testStatus === "active",
    state(row)
  );
}

// 17. A Kiro account that is on, with an old error that is not a ban: its passing expiry check
//     clears the error as before.
{
  const id = await kiroAccount({
    testStatus: "unavailable",
    lastError: "an old 500",
    lastErrorType: "server_error",
    errorCode: 500,
  });
  await testSingleConnection(id, undefined, { background: true });
  const row = await read(id);
  check(
    "Kiro: an account that is on gets its old error cleared by a passing test, as before",
    row?.isActive === true && row?.testStatus === "active" && !row?.lastError,
    state(row)
  );
}
// 18. A provider whose test is not supported: the test sends nothing. It switches on an account
//     that was never on (as before), never a banned one.
{
  const fresh = (await createProviderConnection({
    provider: "made-up-provider",
    authType: "apikey",
    name: "unverifiable-new",
    apiKey: "made-up-key",
    testStatus: "unknown",
    isActive: false,
  })) as { id: string };
  const result = (await testSingleConnection(fresh.id)) as { skipped?: boolean };
  let row = await read(fresh.id);
  check(
    "an unverifiable test switches on an account that was never on, as before",
    result.skipped === true && row?.isActive === true,
    `skipped=${String(result.skipped)} ${state(row)}`
  );
  const banned = (await createProviderConnection({
    provider: "made-up-provider",
    authType: "apikey",
    name: "unverifiable-banned",
    apiKey: "made-up-key-2",
    testStatus: "active",
    isActive: true,
  })) as { id: string };
  await ban(banned.id);
  await testSingleConnection(banned.id);
  row = await read(banned.id);
  check("an unverifiable test never switches on a banned account", offAndBanned(row), state(row));
}

write(failed === 0 ? "connection test keeps a newer ban: all passed" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
