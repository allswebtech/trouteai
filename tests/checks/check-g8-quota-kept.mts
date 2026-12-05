// The last good quota numbers of an account stay when a later usage sync brings none
// (src/lib/usage/providerLimits.ts). When the Kiro quota API refuses the token, the usage
// fetcher answers with a message and an empty quota map ("Kiro quota API rejected the current
// token. Chat may still work."). That is an answer without numbers: the stored entry and the
// in-memory quota state must keep the last numbers, marked old, as for a 429.
// In-process, fetch is replaced: no server, no network. Run from the repository root:
//   sh tests/checks/run.sh check-g8-quota-kept.mts
import { createProviderConnection } from "../../src/lib/db/providers.ts";
import { getProviderLimitsCache } from "../../src/lib/db/providerLimits.ts";
import { getQuotaCache } from "../../src/domain/quotaCache.ts";
import {
  fetchAndPersistProviderLimits,
  syncAllProviderLimits,
} from "../../src/lib/usage/providerLimits.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

process.env.PROVIDER_LIMITS_SYNC_SPACING_MS = "0";
const resetSeconds = Math.floor(Date.UTC(2027, 0, 1) / 1000);
let mode: "ok" | "reject" = "ok";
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
        currentUsageWithPrecision: 120,
        usageLimitWithPrecision: 1000,
      },
    ],
    nextDateReset: resetSeconds,
    subscriptionInfo: { subscriptionTitle: "KIRO PRO" },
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

const alpha = await mk("alpha");

const usedOf = (quotas: unknown) =>
  (quotas as Record<string, { used?: number }> | null | undefined)?.agentic_request?.used;

mode = "ok";
const first = await fetchAndPersistProviderLimits(alpha.id, "manual");
const goodAt = getProviderLimitsCache(alpha.id)?.fetchedAt;
check(
  "a good answer is stored (120 of 1000 used)",
  usedOf(getProviderLimitsCache(alpha.id)?.quotas) === 120,
  JSON.stringify(first.usage.quotas)
);

mode = "reject";
const second = await fetchAndPersistProviderLimits(alpha.id, "manual");
const stored = getProviderLimitsCache(alpha.id);
check(
  "a refused quota API keeps the stored numbers",
  usedOf(stored?.quotas) === 120,
  JSON.stringify(stored)
);
check(
  "the stored time stays the time of the good answer",
  stored?.fetchedAt === goodAt,
  `${stored?.fetchedAt} vs ${goodAt}`
);
check(
  "the answer shows the last numbers marked old, with the reason",
  second.usage._stale === true &&
    usedOf(second.usage.quotas) === 120 &&
    typeof second.usage._staleReason === "string" &&
    /rejected/i.test(String(second.usage._staleReason)),
  JSON.stringify(second.usage)
);
check(
  "the in-memory quota state keeps the window",
  Boolean(getQuotaCache(alpha.id)?.quotas?.agentic_request),
  JSON.stringify(getQuotaCache(alpha.id)?.quotas)
);

const sync = await syncAllProviderLimits({ source: "scheduled" });
check(
  "the scheduled sync keeps the stored numbers too",
  usedOf(getProviderLimitsCache(alpha.id)?.quotas) === 120,
  JSON.stringify({ stored: getProviderLimitsCache(alpha.id), sync: sync.caches[alpha.id] })
);

const bravo = await mk("bravo");
const fresh = await fetchAndPersistProviderLimits(bravo.id, "manual");
check(
  "an account with no numbers yet gets the message",
  typeof fresh.usage.message === "string" && /rejected/i.test(String(fresh.usage.message)),
  JSON.stringify(fresh.usage)
);

mode = "ok";
await fetchAndPersistProviderLimits(alpha.id, "manual");
check(
  "a good answer after that is stored again",
  usedOf(getProviderLimitsCache(alpha.id)?.quotas) === 120 &&
    getProviderLimitsCache(alpha.id)?.fetchedAt !== goodAt
);

check("no request left for another address", unexpected.length === 0, unexpected.join(", "));

process.exit(failed > 0 ? 1 : 0);
