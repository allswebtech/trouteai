// Two Kiro accounts with the same e-mail but different AWS profiles (a Builder ID and an
// organization login of one person, or profiles in two regions) are two connections: adding the
// second one must not overwrite the first, neither when a sign-in route looks for an existing
// account nor when the connection is stored. Only two different profiles decide it: a login whose
// profile lookup failed (no profile) still updates the account with that e-mail.
// In-process, made-up data, no network. Run from the repository root:
//   sh tests/checks/run.sh check-handoff-src-kiro-same-email-profiles.mts
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { createProviderConnection, getProviderConnections, deleteProviderConnections } =
  await import("../../src/lib/db/providers.ts");
const { findKiroConnectionByIdentity } =
  await import("../../src/lib/oauth/kiroConnectionIdentity.ts");

const ARN_US = "arn:aws:codewhisperer:us-east-1:000000000000:profile/FAKEUS";
const ARN_EU = "arn:aws:codewhisperer:eu-central-1:000000000000:profile/FAKEEU";
const EMAIL = "dev@example.test";

// ── 1. Finding an existing account (the sign-in and import routes) ─────────────────────
const stored = [
  { id: "a", authType: "oauth", email: EMAIL, providerSpecificData: { profileArn: ARN_US } },
];
const find = (identity: Record<string, unknown>, list: unknown[] = stored) =>
  (
    findKiroConnectionByIdentity(list as never, { authType: "oauth", ...identity }) as {
      id?: string;
    } | null
  )?.id ?? null;
check(
  "same e-mail, same profile: the account is found",
  find({ email: EMAIL, profileArn: ARN_US }) === "a"
);
check(
  "same e-mail, other profile: a new account",
  find({ email: EMAIL, profileArn: ARN_EU }) === null
);
check(
  "same e-mail in other case, other profile: a new account",
  find({ email: "DEV@Example.Test", profileArn: ARN_EU }) === null
);
check("same e-mail, no profile in the login: the account is found", find({ email: EMAIL }) === "a");
check(
  "same e-mail, the stored account has no profile: it is found",
  find({ email: EMAIL, profileArn: ARN_EU }, [
    { id: "b", authType: "oauth", email: EMAIL, providerSpecificData: {} },
  ]) === "b"
);
check(
  "two accounts with the e-mail: the login goes to the one with its profile",
  find({ email: EMAIL, profileArn: ARN_EU }, [
    ...stored,
    { id: "c", authType: "oauth", email: EMAIL, providerSpecificData: { profileArn: ARN_EU } },
  ]) === "c"
);
check(
  "a stored profile with blanks around it is the same profile",
  find({ email: EMAIL, profileArn: ARN_US }, [
    {
      id: "d",
      authType: "oauth",
      email: EMAIL,
      providerSpecificData: { profileArn: ` ${ARN_US} ` },
    },
  ]) === "d"
);

// ── 2. Storing the connection ───────────────────────────────────────────────────────────
const add = (profileArn: string | undefined, token: string) =>
  createProviderConnection({
    provider: "kiro",
    authType: "oauth",
    email: EMAIL,
    accessToken: `made-up-access-${token}`,
    refreshToken: `made-up-refresh-${token}`,
    providerSpecificData: profileArn
      ? { profileArn, authMethod: "builder-id" }
      : { authMethod: "builder-id" },
    isActive: true,
  }) as Promise<{ id: string }>;
const rows = async () =>
  (await getProviderConnections({ provider: "kiro" })) as Array<{
    id: string;
    providerSpecificData?: { profileArn?: string };
  }>;

const first = await add(ARN_US, "1");
const second = await add(ARN_EU, "2");
let all = await rows();
check(
  "same e-mail, two profiles: two connections",
  all.length === 2 && first.id !== second.id,
  all.map((r) => r.providerSpecificData?.profileArn).join(" | ")
);
check(
  "the first account keeps its own profile",
  all.find((r) => r.id === first.id)?.providerSpecificData?.profileArn === ARN_US
);
const again = await add(ARN_EU, "3");
all = await rows();
check("the same profile again updates its account", again.id === second.id && all.length === 2);
const noProfile = await add(undefined, "4");
all = await rows();
check(
  "a login without a profile updates an account with the e-mail, adds none",
  all.length === 2 && [first.id, second.id].includes(noProfile.id),
  String(all.length)
);
await deleteProviderConnections(all.map((r) => r.id));

// Accounts without any profile keep the old rule: the e-mail decides.
const plainA = await add(undefined, "5");
const plainB = await add(undefined, "6");
check(
  "without profiles the e-mail still decides",
  plainA.id === plainB.id && (await rows()).length === 1
);
// A stored account without a profile is updated by a login that has one (its lookup worked now).
const withArn = await add(ARN_US, "7");
check("a login with a profile updates the account that had none", withArn.id === plainA.id);

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
