// An account that refuses what other accounts answer, in a combo:
// - refusalAccounts.ts: per request, the second different account that refuses it with no output
//   means the request is refused (the same account twice does not; per model key);
// - accountRefusals.ts: three pieces of evidence (refused here, answered by another account) in
//   ten minutes for one account and model reach the request-rejected cooldown; two do not, three
//   spread over eleven minutes do not, a clear resets the count, the map stays under its cap; the
//   cooldown is the existing model-scoped lock with the reason request_rejected and an error on
//   the account, and the answering account is never touched.
// Run from the repository root:
//   sh tests/checks/run.sh check-combo-refusal-accounts.mts
process.on("warning", () => {});
const logged: string[] = [];
console.warn = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
for (const level of ["log", "info", "debug"] as const) console[level] = () => {};

const { noteRefusedAccount, refusedAccountKey, refusedAccountsOf, requestRefusedLine } =
  await import("../../open-sse/services/combo/refusalAccounts.ts");
const refusals = await import("../../open-sse/services/accountRefusals.ts");
const { getModelLockoutInfo } = await import("../../open-sse/services/accountFallback.ts");
const { createProviderConnection, getProviderConnectionById } =
  await import("../../src/lib/db/providers.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

// ── B4: the bound of two accounts per request ──
{
  const seen = new Map<string, Set<string>>();
  const first = noteRefusedAccount(seen, "kiro/claude-sonnet-5", "acct-a");
  const again = noteRefusedAccount(seen, "kiro/claude-sonnet-5", "acct-a");
  check("one account refusing (twice) does not refuse the request", !first && !again);
  const other = noteRefusedAccount(seen, "kiro/claude-opus-5.5", "acct-b");
  check("an account refusing another model counts for that model only", !other);
  const second = noteRefusedAccount(seen, "kiro/claude-sonnet-5", "acct-b");
  check("a second different account refusing the same model refuses the request", second);
  check(
    "the account key: the answer's connection, else the step's, else the attempt",
    refusedAccountKey("sel", "step", 3) === "sel" &&
      refusedAccountKey(undefined, "step", 3) === "step" &&
      refusedAccountKey(undefined, undefined, 3) === "attempt:3"
  );
  noteRefusedAccount(seen, "kiro/m", refusedAccountKey(undefined, undefined, 0));
  noteRefusedAccount(seen, "kiro/m", "acct-c");
  check(
    "only real accounts are evidence against an account",
    refusedAccountsOf(seen, "kiro/m").join() === "acct-c" &&
      refusedAccountsOf(seen, "kiro/none").length === 0
  );
  check(
    "the log line says the request is refused",
    requestRefusedLine("kiro/claude-sonnet-5") ===
      "kiro/claude-sonnet-5 refused on 2 accounts of this request: the request is refused; the refusal is the answer"
  );
}

// ── B5: evidence against an account, by the test clock ──
{
  const MIN = 60_000;
  const t0 = 1_000_000_000_000;
  refusals.resetAccountRefusals();
  const a = refusals.noteAccountRefusal("acct-a", "m", t0);
  const b = refusals.noteAccountRefusal("acct-a", "m", t0 + 1 * MIN);
  check("two pieces in ten minutes do not reach the threshold", !a && !b);
  check(
    "three pieces in ten minutes reach it",
    refusals.noteAccountRefusal("acct-a", "m", t0 + 9 * MIN)
  );
  check(
    "the count starts again after the threshold",
    !refusals.noteAccountRefusal("acct-a", "m", t0 + 9 * MIN + 1)
  );

  refusals.resetAccountRefusals();
  refusals.noteAccountRefusal("acct-s", "m", t0);
  refusals.noteAccountRefusal("acct-s", "m", t0 + 5.5 * MIN);
  check(
    "three pieces spread over eleven minutes do not reach it",
    !refusals.noteAccountRefusal("acct-s", "m", t0 + 11 * MIN)
  );

  refusals.resetAccountRefusals();
  refusals.noteAccountRefusal("acct-c", "m", t0);
  refusals.noteAccountRefusal("acct-c", "m", t0 + MIN);
  refusals.clearAccountRefusals("acct-c", "m");
  check(
    "an answer of the account clears its count",
    !refusals.noteAccountRefusal("acct-c", "m", t0 + 2 * MIN)
  );
  check(
    "the count is per account and model",
    !refusals.noteAccountRefusal("acct-c", "other", t0 + 2 * MIN) &&
      !refusals.noteAccountRefusal("acct-d", "m", t0 + 2 * MIN)
  );

  refusals.resetAccountRefusals();
  for (let i = 0; i < refusals.ACCOUNT_REFUSAL_MAX_KEYS + 50; i++) {
    refusals.noteAccountRefusal(`acct-${i}`, "m", t0);
  }
  check(
    "the map stays at or under its cap",
    refusals.accountRefusalKeyCount() <= refusals.ACCOUNT_REFUSAL_MAX_KEYS,
    `${refusals.accountRefusalKeyCount()} keys`
  );
  check(
    "the constants: 10 minutes, 3 pieces, 2000 keys",
    refusals.ACCOUNT_REFUSAL_WINDOW_MS === 10 * MIN &&
      refusals.ACCOUNT_REFUSAL_THRESHOLD === 3 &&
      refusals.ACCOUNT_REFUSAL_MAX_KEYS === 2000
  );
}

// ── B5: the third piece reaches the request-rejected cooldown ──
{
  refusals.resetAccountRefusals();
  const account = (name: string) =>
    createProviderConnection({
      provider: "kiro",
      authType: "oauth",
      name,
      accessToken: `fake-token-${name}`,
      refreshToken: null,
      testStatus: "active",
      isActive: true,
    }) as Promise<{ id: string }>;
  const refusing = await account("refusing");
  const answering = await account("answering");
  const once = () =>
    refusals.noteRefusalsAnsweredElsewhere({
      provider: "kiro",
      model: "claude-sonnet-5",
      answeringConnectionId: answering.id,
      refusedConnectionIds: [refusing.id, answering.id],
    });
  await once();
  await once();
  check("two pieces: no lock yet", !getModelLockoutInfo("kiro", refusing.id, "claude-sonnet-5"));
  await once();
  const lock = getModelLockoutInfo("kiro", refusing.id, "claude-sonnet-5") as {
    reason?: string;
    remainingMs?: number;
  } | null;
  check(
    "three pieces: the model is locked on the refusing account for the first rung (5 min), reason request_rejected",
    lock?.reason === "request_rejected" &&
      typeof lock.remainingMs === "number" &&
      lock.remainingMs > 4 * 60_000 &&
      lock.remainingMs <= 5 * 60_000,
    JSON.stringify(lock)
  );
  const row = (await getProviderConnectionById(refusing.id)) as Record<string, unknown> | null;
  check(
    "the refusing account shows the error, and stays active",
    row?.lastErrorType === "request_rejected" &&
      row?.lastError === refusals.ACCOUNT_REFUSAL_MESSAGE &&
      row?.isActive !== false &&
      row?.testStatus === "active",
    JSON.stringify({ type: row?.lastErrorType, error: row?.lastError, status: row?.testStatus })
  );
  check(
    "the server log has the existing cooldown line",
    logged.some((l) =>
      l.includes(
        "request refused by upstream (200) for model claude-sonnet-5 — model out of rotation for 300s"
      )
    ),
    logged
      .filter((l) => l.includes("refused"))
      .join(" | ")
      .slice(0, 300)
  );
  const fine = (await getProviderConnectionById(answering.id)) as Record<string, unknown> | null;
  check(
    "the answering account is untouched: no lock, no error",
    !getModelLockoutInfo("kiro", answering.id, "claude-sonnet-5") && !fine?.lastErrorType
  );
}

process.stdout.write(failed ? `\n${failed} FAILED\n` : "\nall passed\n");
process.exit(failed ? 1 : 0);
