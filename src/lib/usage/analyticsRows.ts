/**
 * The SQL part of GET /api/usage/analytics: every grouped scan of `usage_history`,
 * `daily_usage_summary` and `call_logs` the report needs, as plain rows. Pricing and the
 * response shape stay in the route.
 *
 * Kept apart so the scans can run on a worker thread with a read-only connection
 * (analyticsRowsWorker.ts, started by analyticsRowsClient.ts): on a busy install one report
 * scans the same hundreds of thousands of rows a dozen times, and on the server's own thread
 * that held every other request, /v1 traffic included, for as long as it took.
 *
 * Everything in a spec and in the result is plain data (strings, numbers, arrays, objects,
 * Maps), so it crosses to a worker and back unchanged.
 */
import {
  getUsageSummary,
  getDailyUsage,
  getDailyCostRows,
  getHeatmapRows,
  getProviderUsageRows,
  getAccountCostRows,
  getAccountUsageRows,
  getApiKeyUsageRows,
  getApiKeyTotalsRows,
  getApiKeyMetadataRows,
  getWeeklyPatternRows,
  getPresetCostModelRows,
  type AnalyticsParams,
  type BuildUnifiedSourceOptions,
} from "@/lib/db/usageAnalytics";
import { getFallbackStats, getErrorTypeBreakdown } from "@/lib/db/callLogStats";
import { getCachedInputAnalytics } from "@/lib/db/cachedInputAnalytics";
import { normalizeModelName } from "./costCalculator";

export interface AnalyticsRowsSpec {
  /** "apiKeys": only the per-key totals (API Manager); "full": the whole report. */
  view: "apiKeys" | "full";
  whereClause: string;
  params: AnalyticsParams;
  apiKeyWhereClause: string;
  accountCostWhereClause: string;
  unifiedSource: string;
  unifiedParams: AnalyticsParams;
  timeZone: string;
  heatmapConditions: string[];
  heatmapParams: AnalyticsParams;
  cachedInputOptions: BuildUnifiedSourceOptions;
  /** The preset ranges other than the report's own range, each with its own source. */
  presets: Array<{ range: string; unifiedSource: string; unifiedParams: AnalyticsParams }>;
}

export interface FullAnalyticsRows {
  view: "full";
  summaryRow: ReturnType<typeof getUsageSummary>;
  dailyRows: ReturnType<typeof getDailyUsage>;
  dailyCostRows: ReturnType<typeof getDailyCostRows>;
  heatmapRows: ReturnType<typeof getHeatmapRows>;
  providerRows: ReturnType<typeof getProviderUsageRows>;
  accountCostRows: ReturnType<typeof getAccountCostRows>;
  accountRows: ReturnType<typeof getAccountUsageRows>;
  apiKeyRows: ReturnType<typeof getApiKeyUsageRows>;
  apiKeyMetadataRows: ReturnType<typeof getApiKeyMetadataRows>;
  weeklyRows: ReturnType<typeof getWeeklyPatternRows>;
  fallbackRow: ReturnType<typeof getFallbackStats>;
  errorBreakdown: ReturnType<typeof getErrorTypeBreakdown>;
  cachedInput: ReturnType<typeof getCachedInputAnalytics>;
  presetRows: Record<string, ReturnType<typeof getPresetCostModelRows>>;
}

export interface ApiKeyAnalyticsRows {
  view: "apiKeys";
  apiKeyTotalsRows: ReturnType<typeof getApiKeyTotalsRows>;
}

export type AnalyticsRows = FullAnalyticsRows | ApiKeyAnalyticsRows;

/** Run every query of one report, in the order the route ran them. Synchronous. */
export function collectAnalyticsRows(spec: AnalyticsRowsSpec): AnalyticsRows {
  if (spec.view === "apiKeys") {
    return {
      view: "apiKeys",
      apiKeyTotalsRows: getApiKeyTotalsRows(spec.apiKeyWhereClause, spec.params),
    };
  }
  const { unifiedSource, unifiedParams, timeZone } = spec;
  const summaryRow = getUsageSummary(unifiedSource, unifiedParams);
  const dailyRows = getDailyUsage(unifiedSource, unifiedParams, timeZone);
  const dailyCostRows = getDailyCostRows(unifiedSource, unifiedParams, timeZone);
  const heatmapRows = getHeatmapRows(spec.heatmapConditions, spec.heatmapParams, timeZone);
  const providerRows = getProviderUsageRows(unifiedSource, unifiedParams);
  const accountCostRows = getAccountCostRows(spec.accountCostWhereClause, spec.params);
  const accountRows = getAccountUsageRows(spec.accountCostWhereClause, spec.params);
  const apiKeyRows = getApiKeyUsageRows(spec.apiKeyWhereClause, spec.params);
  const apiKeyMetadataRows = getApiKeyMetadataRows(spec.apiKeyWhereClause, spec.params);
  const weeklyRows = getWeeklyPatternRows(unifiedSource, unifiedParams, timeZone);
  const fallbackRow = getFallbackStats(spec.whereClause, spec.params);
  const errorBreakdown = getErrorTypeBreakdown(spec.whereClause, spec.params);
  const cachedInput = getCachedInputAnalytics(spec.cachedInputOptions, normalizeModelName);
  const presetRows: FullAnalyticsRows["presetRows"] = {};
  for (const preset of spec.presets) {
    presetRows[preset.range] = getPresetCostModelRows(preset.unifiedSource, preset.unifiedParams);
  }
  return {
    view: "full",
    summaryRow,
    dailyRows,
    dailyCostRows,
    heatmapRows,
    providerRows,
    accountCostRows,
    accountRows,
    apiKeyRows,
    apiKeyMetadataRows,
    weeklyRows,
    fallbackRow,
    errorBreakdown,
    cachedInput,
    presetRows,
  };
}
