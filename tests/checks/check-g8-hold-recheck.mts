// The end of a guessed quota hold (src/lib/usage/quotaHoldRecheck.ts): the usage sync is asked
// for the account. Its rule: when the sync says the quota is used up until a date, the account
// is held until then; when the quota has some left, or the sync could not answer, the hold
// ends and one request finds out. An answer that only repeats the last stored numbers (marked
// old, because the quota API refused the token) is a sync that could not answer.
// In-process, fetch is replaced: no server, no network. Run from the repository root:
//   sh tests/checks/run.sh check-g8-hold-recheck.mts
import { createProviderConnection, getProviderConnectionById } from "../../src/lib/db/providers.ts";
import { fetchAndPersistProviderLimits } from "../../src/lib/usage/providerLimits.ts";
import { recheckQuotaHold } from "../../src/lib/usage/quotaHoldRecheck.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const resetMs = Date.UTC(2027, 0, 1);
let mode: "usedUp" | "someLeft" | "reject" = "usedUp";
const unexpected: string[] = [];

globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!/getUsageLimits|codewhisperer|amazonaws\.com/i.test(url)) {
    unexpected.push(url);
    return new Response("not here", { status: 404 });
  }
  if (mode === "reject") {
    return new Response('{"message":"The bearer token is not valid"}', { status: 403 });
  }
  return Response.json({
    usageBreakdownList: [
      {
        resourceType: "AGENTIC_REQUEST",
        currentUsageWithPrecision: mode === "usedUp" ? 1000 : 400,
        usageLimitWithPrecision: 1000,
      },
    ],
    nextDateReset: Math.floor(resetMs / 1000),
  });
}) as typeof fetch;

const mk = async (name: string) =>
  (await createProviderConnection({
    provider: "kiro",
    authType: "oauth",
    name,
    accessToken: ["fake", "token", name].join("-"),
    refreshToken: ["fake", "refresh", name].join("-"),
    isActive: true,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    providerSpecificData: {
      profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST",
      authMethod: "builder-id",
    },
  } as never)) as { id: string };

const until = async (id: string) =>
  ((await getProviderConnectionById(id)) as { rateLimitedUntil?: string | null } | null)
    ?.rateLimitedUntil ?? null;

// A fresh answer that says used up holds until its reset.
const a = await mk("alpha");
mode = "usedUp";
const heldFresh = await recheckQuotaHold(a.id);
check(
  "a fresh used-up answer holds until its reset",
  heldFresh === "held" && (await until(a.id)) === new Date(resetMs).toISOString(),
  `${heldFresh} until ${await until(a.id)}`
);

// A fresh answer with quota left ends the hold.
mode = "someLeft";
const releasedFresh = await recheckQuotaHold(a.id);
check(
  "a fresh answer with quota left ends the hold",
  releasedFresh === "released" && (await until(a.id)) === null,
  `${releasedFresh} until ${await until(a.id)}`
);

// The last good numbers said used up; now the quota API refuses the token.
const b = await mk("bravo");
mode = "usedUp";
await fetchAndPersistProviderLimits(b.id, "manual");
mode = "reject";
const refused = await recheckQuotaHold(b.id);
check(
  "a refused quota API (only old numbers) ends the hold",
  refused === "released" && (await until(b.id)) === null,
  `${refused} until ${await until(b.id)}`
);

check("no request left for another address", unexpected.length === 0, unexpected.join(", "));

process.exit(failed > 0 ? 1 : 0);
