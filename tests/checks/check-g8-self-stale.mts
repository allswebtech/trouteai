// The account quota of GET /v1/me/status (src/lib/usage/apiKeySelfService.ts) after a failed
// usage fetch. The provider-limits layer then answers with the last stored numbers marked old
// (`_stale`, `_staleSince`); the key holder must be told that they are old and since when,
// not shown them as the current numbers. A fresh answer carries no such mark.
// Run from the repository root:
//   sh tests/checks/run.sh check-g8-self-stale.mts
import { buildApiKeySelfServiceStatus } from "../../src/lib/usage/apiKeySelfService.ts";
import { createQuotaRefreshTracker } from "../../src/lib/usage/apiKeySelfServiceAccounts.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const now = Date.UTC(2026, 11, 5, 12, 0, 0);
const since = "2026-12-05T09:30:00.000Z";
const quota = { used: 120, total: 1000, remaining: 880, resetAt: "2027-01-01T00:00:00.000Z" };

async function accountQuotaFor(usage: Record<string, unknown>) {
  const status = await buildApiKeySelfServiceStatus(
    {
      id: "key-1",
      name: "key one",
      scopes: ["self:usage", "self:account-quota"],
      allowedConnections: ["conn-1"],
    },
    {
      now: () => now,
      getCostSummary: () => ({
        budget: null,
        totalCostMonth: 0,
        totalCostPeriod: 0,
        activeLimitUsd: 0,
        resetInterval: null,
        budgetResetAt: null,
        periodStartAt: null,
        nextResetAt: null,
        warningThreshold: null,
      }),
      checkBudget: () => null,
      getDbInstance: () => ({ prepare: () => ({ get: () => ({}), all: () => [] }) }),
      getProviderConnectionById: async (id: string) => ({ id, provider: "kiro", isActive: true }),
      getProviderConnections: async () => [],
      // A fresh refresh tracker per call: the process-wide one would serve the first answer again.
      quotaRefreshTracker: createQuotaRefreshTracker(),
      fetchAndPersistProviderLimits: async () => ({ usage }),
    }
  );
  return (status as { accountQuota?: Record<string, unknown> }).accountQuota ?? null;
}

const old = await accountQuotaFor({
  plan: "KIRO PRO",
  quotas: { agentic_request: quota },
  message: null,
  _stale: true,
  _staleSince: since,
  _staleReason: "Kiro quota API rejected the current token. Chat may still work.",
});
check(
  "old numbers are still given",
  Boolean((old?.quotas as Record<string, unknown>)?.agentic_request),
  JSON.stringify(old)
);
check("old numbers are marked old", old?.stale === true, JSON.stringify(old));
check("the mark says since when", old?.staleSince === since, JSON.stringify(old));

const fresh = await accountQuotaFor({ plan: "KIRO PRO", quotas: { agentic_request: quota } });
check(
  "fresh numbers carry no old mark",
  Boolean((fresh?.quotas as Record<string, unknown>)?.agentic_request) &&
    fresh?.stale === undefined &&
    fresh?.staleSince === undefined,
  JSON.stringify(fresh)
);

process.exit(failed > 0 ? 1 : 0);
