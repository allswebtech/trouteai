// The Limits page shows a Kiro account with paid overage by its real plan credits. Before, its
// card said "100% left" next to "9,565.77 / 10,000" (the usage reading forced 100% for every
// account with overage on), and the cached view could turn those numbers into an unknown "0% left"
// whenever a later routing look (which keeps no fraction for an uncapped window) was newer.
// Routing stays as it was: overage still keeps the account usable past its plan.
// Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-limits-kiro-overage.mts
import { randomUUID } from "node:crypto";

const { buildKiroUsageResult } = await import("../../open-sse/services/usage/kiro.ts");
const { convertUsageToQuotaInfo } = await import("../../open-sse/services/genericQuotaFetcher.ts");
const { setQuotaCache, isQuotaExhaustedForRequest } =
  await import("../../src/domain/quotaCache.ts");
const { setProviderLimitsCache } = await import("../../src/lib/db/providerLimits.ts");
const { projectQuotaDisplay, getProviderLimitsDisplayMap } =
  await import("../../src/lib/usage/quotaDisplay.ts");
const { parseQuotaData } =
  await import("../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/quotaParsing.ts");
const { getQuotaRemainingPercentage, shouldShowQuotaUsageCount } =
  await import("../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.tsx");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
type Json = any;

const RESET = new Date(Date.now() + 18 * 86_400_000).toISOString();
// The GetUsageLimits answer of a Kiro Power account: 10,000 credits a month.
function kiroAnswer(used: number, overage: boolean | "flag", total = 10000) {
  return {
    nextDateReset: RESET,
    subscriptionInfo: { subscriptionTitle: "KIRO POWER" },
    ...(overage === "flag" ? { overageEnabled: true } : {}),
    ...(overage === true ? { overageConfiguration: { overageStatus: "ENABLED" } } : {}),
    usageBreakdownList: [
      {
        resourceType: "CREDIT",
        currentUsageWithPrecision: used,
        usageLimitWithPrecision: total,
      },
    ],
  };
}
const credit = (answer: Json): Json => (buildKiroUsageResult(answer) as Json).quotas.credit;
// What the card prints: the same functions QuotaCardExpanded uses for the row.
function cardText(result: Json): string {
  const row = parseQuotaData("kiro", result)[0];
  const pct = Math.round(getQuotaRemainingPercentage(row));
  const count = shouldShowQuotaUsageCount(row) ? ` · ${row.used} / ${row.total}` : "";
  return `${pct}% left${count}`;
}

// 1. The usage reading of an account with overage on
{
  const q = credit(kiroAnswer(9565.77, true));
  check(
    "overage on, 9,565.77 of 10,000 used: plan credits left are about 4%, not 100%",
    Math.abs(q.remainingPercentage - 4.3423) < 0.01,
    String(q.remainingPercentage)
  );
  check("overage on: still marked unlimited for routing", q.unlimited === true);
  check("overage on: the numbers are kept", q.used === 9565.77 && q.total === 10000);
  const over = credit(kiroAnswer(11599.13, true));
  check(
    "overage on, past the plan (11,599 of 10,000): 0% left, not 100%",
    over.remainingPercentage === 0,
    String(over.remainingPercentage)
  );
  const fresh = credit(kiroAnswer(0, "flag"));
  check(
    "overage flag form, nothing used: 100% left",
    fresh.remainingPercentage === 100,
    String(fresh.remainingPercentage)
  );
  const noPlan = credit(kiroAnswer(5, true, 0));
  check("overage on, no plan total: 100% as before", noPlan.remainingPercentage === 100);
  const off = credit(kiroAnswer(9818.41, false));
  check(
    "overage off: the reading is unchanged (no percentage, not unlimited)",
    off.remainingPercentage === undefined && off.unlimited === false && off.used === 9818.41
  );
}

// 2. Routing reads the same answer exactly as before
{
  const result = buildKiroUsageResult(kiroAnswer(11599.13, true)) as Json;
  const info = convertUsageToQuotaInfo(result, { provider: "kiro" }) as Json;
  check(
    "routing: an overage account past its plan is read as uncapped",
    info?.unlimited === true && info?.percentUsed === 0,
    JSON.stringify(info)
  );
  const id = `kiro-${randomUUID().slice(0, 8)}`;
  setQuotaCache(id, "kiro", result.quotas);
  check(
    "routing: an overage account past its plan is not blocked",
    !isQuotaExhaustedForRequest(id, "kiro", "claude-opus-5.5")
  );
  const offId = `kiro-${randomUUID().slice(0, 8)}`;
  setQuotaCache(offId, "kiro", (buildKiroUsageResult(kiroAnswer(10000, false)) as Json).quotas);
  check(
    "routing: an account without overage that used its plan is still blocked",
    isQuotaExhaustedForRequest(offId, "kiro", "claude-opus-5.5")
  );
}

// 3. What the card shows right after Refresh (the reading as the route returns it)
{
  check(
    "card, overage on, 9,565.77 used",
    cardText(buildKiroUsageResult(kiroAnswer(9565.77, true))) === "4% left · 9565.77 / 10000",
    cardText(buildKiroUsageResult(kiroAnswer(9565.77, true)))
  );
  check(
    "card, overage on, past the plan",
    cardText(buildKiroUsageResult(kiroAnswer(11599.13, true))) === "0% left · 11599.13 / 10000",
    cardText(buildKiroUsageResult(kiroAnswer(11599.13, true)))
  );
  check(
    "card, overage off: unchanged",
    cardText(buildKiroUsageResult(kiroAnswer(2602.73, false))) === "74% left · 2602.73 / 10000",
    cardText(buildKiroUsageResult(kiroAnswer(2602.73, false)))
  );
}

// 4. The cached view: a later look without a fraction keeps the measured numbers
{
  const id = `kiro-${randomUUID().slice(0, 8)}`;
  const result = buildKiroUsageResult(kiroAnswer(9565.77, true)) as Json;
  // The refresh writes the reading, then routing records its own look a moment later (it keeps
  // no fraction for an uncapped window).
  setProviderLimitsCache(id, {
    ...result,
    message: null,
    fetchedAt: new Date(Date.now() - 1000).toISOString(),
    source: "manual",
  });
  setQuotaCache(id, "kiro", result.quotas);
  const shown = getProviderLimitsDisplayMap()[id] as Json;
  const window = shown?.quotas?.credit;
  check(
    "cached view keeps the reading (used, total) after routing's look",
    window?.used === 9565.77 && window?.total === 10000,
    JSON.stringify(window)
  );
  check(
    "cached view: the card still says 4% left with its numbers",
    cardText(shown) === "4% left · 9565.77 / 10000",
    cardText(shown)
  );

  // The same rule on plain rows, with what must still overlay.
  const fetchedAt = new Date(Date.now() - 60_000).toISOString();
  const later = new Date(Date.now() - 1000).toISOString();
  const caches: Json = {
    a: {
      quotas: {
        credit: {
          used: 9000,
          total: 10000,
          remaining: 1000,
          remainingPercentage: 10,
          unlimited: true,
        },
      },
      plan: null,
      message: null,
      fetchedAt,
    },
    b: {
      quotas: { weekly: { used: 40, total: 100, remainingPercentage: 60 } },
      plan: null,
      message: null,
      fetchedAt,
    },
    c: { quotas: {}, plan: null, message: null, fetchedAt },
  };
  const snapshot = (
    connection_id: string,
    window_key: string,
    pct: number | null,
    raw: string | null
  ) => ({
    connection_id,
    window_key,
    remaining_percentage: pct,
    next_reset_at: null,
    created_at: later,
    raw_data: raw,
  });
  const out = projectQuotaDisplay(caches, [
    snapshot("a", "credit", 0, '{"fractionReported":false}'),
    snapshot("b", "weekly", 25, null),
    snapshot("c", "model_x", 0, '{"fractionReported":false}'),
  ]) as Json;
  check(
    "a look without a fraction does not replace measured numbers",
    out.a.quotas.credit.remainingPercentage === 10 && out.a.quotas.credit.total === 10000,
    JSON.stringify(out.a.quotas.credit)
  );
  check(
    "a newer measured percentage still overlays (25%)",
    out.b.quotas.weekly.remainingPercentage === 25 && out.b.source === "quota-snapshot"
  );
  check(
    "a window with no reading still shows as not reported",
    out.c.quotas.model_x?.fractionReported === false
  );
  const retired = projectQuotaDisplay(caches, [
    snapshot("a", "credit", null, '{"retired":true}'),
  ]) as Json;
  check("a retired window is still removed", retired.a.quotas.credit === undefined);
}

if (failed) process.exitCode = 1;
