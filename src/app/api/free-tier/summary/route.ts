import {
  computeFreeModelTotals,
  computePublicFreeHeadline,
  computeRowSumMirror,
} from "@trouteai/open-sse/config/freeModelCatalog.ts";
import {
  FREE_CATALOG_CURATED_AT,
  FREE_MODEL_BUDGETS,
} from "@trouteai/open-sse/config/freeModelCatalog.data.ts";
import { REGISTRY } from "@trouteai/open-sse/config/providerRegistry.ts";
import { sumUsageTokensThisMonth } from "@/lib/db/usageSummary";
import type { FreeTierSummary } from "@/shared/types/freeTierSummary";
import { isAuthenticated } from "@/shared/utils/apiAuth";
import { listNoCredentialProviders } from "@/shared/utils/providerCredentialRequirement";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

const RELEASE_BY_KEY = new Map(
  FREE_MODEL_BUDGETS.map((entry) => [`${entry.provider}:${entry.modelId}`, entry])
);

export function OPTIONS(): Response {
  return new Response(null, { status: 204, headers: CORS });
}

/**
 * usedThisMonth/remaining reveal the operator's own local usage; unlike the catalog totals,
 * that is not meant to be public. Withheld from unauthenticated callers instead of gating the
 * whole route, so the public catalog fields stay served to everyone.
 */
function usageFields(
  authed: boolean,
  steadyRecurringTokens: number
): Pick<FreeTierSummary, "usedThisMonth" | "remaining"> {
  if (!authed) return { usedThisMonth: null, remaining: null };
  const usedThisMonth = sumUsageTokensThisMonth();
  return { usedThisMonth, remaining: Math.max(0, steadyRecurringTokens - usedThisMonth) };
}

/** The summary of the catalog this release ships (there is no other source). */
type FreeTierSummaryBody = Omit<FreeTierSummary, "activePromotions" | "priceReference">;

export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const excludeTosAvoid = url.searchParams.get("excludeTosAvoid") === "1";
  const totals = computeFreeModelTotals({ excludeTosAvoid });
  const headline = computePublicFreeHeadline();
  const rowSum = computeRowSumMirror({ asOf: new Date() });
  const servedAt = new Date().toISOString();

  // Wildcard CORS serves the public catalog; authentication controls access to the operator's
  // local usage and remaining tokens.
  const authed = await isAuthenticated(req);

  const body: FreeTierSummaryBody = {
    ...totals,
    perModel: totals.perModel.map((row) => ({
      ...row,
      inRelease: RELEASE_BY_KEY.has(`${row.provider}:${row.modelId}`),
      routable: Object.hasOwn(REGISTRY, row.provider),
    })),
    ...usageFields(authed, totals.steadyRecurringTokens),
    catalogUpdatedAt: FREE_CATALOG_CURATED_AT,
    catalogSource: "baseline",
    source: {
      kind: "release",
      version: null,
      generatedAt: FREE_CATALOG_CURATED_AT,
      servedAt,
    },
    // Computed here, not in the component: deriving it client-side would pull
    // the whole provider REGISTRY into the browser bundle.
    noCredentialProviders: listNoCredentialProviders(),
    rowSumSource: "release",
    rowSum: {
      method: rowSum.method,
      liveTokens: rowSum.liveTokens,
      retiredTokens: rowSum.retiredTokens,
      totalTokens: rowSum.totalTokens,
      retiredShare: rowSum.retiredShare,
    },
    realTokens: headline.steadyRecurringTokens,
    socialGatedTokens: headline.socialGatedRecurringTokens,
  };
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json", ...CORS },
  });
}
