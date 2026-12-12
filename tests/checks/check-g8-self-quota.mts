// The account quota a key holder reads from GET /v1/me/status (scope self:account-quota),
// built by buildApiKeySelfServiceStatus (src/lib/usage/apiKeySelfService.ts). A quota of the
// usage fetchers carries counts (used, total, remaining) and sometimes the percentages; Kiro
// sends credits (500 of 1000), Claude and Codex send percent with total 100. The answer must
// give the used and remaining share in percent, never a count read as a percent.
// Run from the repository root:
//   sh tests/checks/run.sh check-g8-self-quota.mts
import { buildApiKeySelfServiceStatus } from "../../src/lib/usage/apiKeySelfService.ts";
import { createQuotaRefreshTracker } from "../../src/lib/usage/apiKeySelfServiceAccounts.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const now = Date.UTC(2026, 11, 5, 12, 0, 0);
const resetAt = "2027-01-01T00:00:00.000Z";

async function windowFor(provider: string, quota: Record<string, unknown>) {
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
      getProviderConnectionById: async (id: string) => ({ id, provider, isActive: true }),
      getProviderConnections: async () => [],
      // A fresh refresh tracker per call: the process-wide one would serve the first answer again.
      quotaRefreshTracker: createQuotaRefreshTracker(),
      fetchAndPersistProviderLimits: async () => ({ usage: { plan: "Pro", quotas: { q: quota } } }),
    }
  );
  const accountQuota = (status as { accountQuota?: { quotas?: Record<string, unknown> } })
    .accountQuota;
  return (accountQuota?.quotas?.q ?? null) as {
    usedPercentage: number;
    remainingPercentage: number;
    resetAt: string | null;
  } | null;
}

function show(w: unknown) {
  return JSON.stringify(w);
}

const cases: Array<[string, string, Record<string, unknown>, number, number]> = [
  [
    "Kiro 500 of 1000 credits is 50 % used, 50 % left",
    "kiro",
    { used: 500, total: 1000, remaining: 500, resetAt, unlimited: false },
    50,
    50,
  ],
  [
    "Kiro 0 of 50 credits is 0 % used, 100 % left",
    "kiro",
    { used: 0, total: 50, remaining: 50, resetAt, unlimited: false },
    0,
    100,
  ],
  [
    "Kiro 1500 of 1000 credits (overage) is 100 % used, 0 % left",
    "kiro",
    { used: 1500, total: 1000, remaining: -500, resetAt, unlimited: false },
    100,
    0,
  ],
  [
    "Kiro with overage on (unlimited, 100 % left) is 0 % used",
    "kiro",
    { used: 500, total: 1000, remaining: 500, remainingPercentage: 100, resetAt, unlimited: true },
    0,
    100,
  ],
  [
    "Claude 87 % used (total 100) stays 87 % used, 13 % left",
    "claude",
    { used: 87, total: 100, remaining: 13, remainingPercentage: 13, resetAt, unlimited: false },
    87,
    13,
  ],
  [
    "Codex 40 % used (total 100, no percentage field) is 40 % used, 60 % left",
    "codex",
    { used: 40, total: 100, remaining: 60, resetAt, unlimited: false },
    40,
    60,
  ],
];

for (const [name, provider, quota, usedPct, remainingPct] of cases) {
  const w = await windowFor(provider, quota);
  check(
    name,
    w !== null && w.usedPercentage === usedPct && w.remainingPercentage === remainingPct,
    show(w)
  );
}

const withReset = await windowFor("kiro", { used: 1, total: 2, resetAt, unlimited: false });
check("the reset time is kept", withReset?.resetAt === resetAt, show(withReset));

process.exit(failed > 0 ? 1 : 0);
