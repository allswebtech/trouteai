"use client";

/**
 * Provider Stats Dashboard
 *
 * Shows per-provider and per-model statistics aggregated from call_logs,
 * plus in-memory combo metrics and telemetry data.
 */

import { useState, useEffect, useCallback, Fragment } from "react";
import { useTranslations } from "next-intl";
import { useProviderNodeMap, resolveProviderName } from "@/lib/display/useProviderNodeMap";
import { GroupHead, RefreshBar, Rows, ScrollX, Stat, StatGrid } from "@/shared/components/easy";

interface ProviderStat {
  provider: string;
  totalRequests: number;
  successfulRequests: number;
  avgLatencyMs: number;
  totalTokensIn: number;
  totalTokensOut: number;
}

interface ModelStat {
  provider: string;
  model: string;
  requests: number;
  avgLatencyMs: number;
  successfulRequests: number;
}

interface ToolLatencyStat {
  avgTtftAfterToolMs: number;
  avgGapAfterToolMs: number;
  measurementCount: number;
}

type SortKey =
  | "totalRequests"
  | "successfulRequests"
  | "avgLatencyMs"
  | "totalTokensIn"
  | "totalTokensOut"
  | "avgTtftAfterToolMs"
  | "avgGapAfterToolMs";
type SortDir = "asc" | "desc";

function formatNumber(n: number | null): string {
  if (n == null) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toString();
}

function formatLatency(ms: number | null): string {
  if (ms == null) return "—";
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}

function successRate(successful: number, total: number): string {
  if (total === 0) return "—";
  return `${((successful / total) * 100).toFixed(1)}%`;
}

export default function ProviderStatsPage() {
  const t = useTranslations("providerStats");
  const nodeMap = useProviderNodeMap();
  const [data, setData] = useState<{
    providers: ProviderStat[];
    models: ModelStat[];
    comboMetrics: Record<string, unknown>;
    telemetry: Record<string, unknown>;
    toolLatency: Record<string, ToolLatencyStat>;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastRefresh, setLastRefresh] = useState<Date | null>(null);
  const [sortKey, setSortKey] = useState<SortKey>("totalRequests");
  const [sortDir, setSortDir] = useState<SortDir>("desc");
  const [expandedProvider, setExpandedProvider] = useState<string | null>(null);

  const fetchData = useCallback(async () => {
    try {
      const res = await fetch("/api/provider-stats");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      setData(json);
      setError(null);
      setLastRefresh(new Date());
    } catch (err) {
      setError(err instanceof Error ? err.message : t("unknownError"));
    }
  }, [t]);

  useEffect(() => {
    fetchData();
    const interval = setInterval(fetchData, 30000);
    return () => clearInterval(interval);
  }, [fetchData]);

  const handleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir(sortDir === "desc" ? "asc" : "desc");
    } else {
      setSortKey(key);
      setSortDir("desc");
    }
  };

  // Compute summary stats
  const totalRequests = data?.providers.reduce((s, p) => s + (p.totalRequests || 0), 0) ?? 0;
  const totalSuccessful = data?.providers.reduce((s, p) => s + (p.successfulRequests || 0), 0) ?? 0;
  const avgLatency = data?.providers.length
    ? Math.round(
        data.providers.reduce((s, p) => s + (p.avgLatencyMs || 0), 0) / data.providers.length
      )
    : 0;
  const activeProviders = data?.providers.length ?? 0;

  // Sorted providers
  const sortedProviders = [...(data?.providers ?? [])].sort((a, b) => {
    if (sortKey === "avgTtftAfterToolMs" || sortKey === "avgGapAfterToolMs") {
      const aLatency = data?.toolLatency?.[a.provider] ?? null;
      const bLatency = data?.toolLatency?.[b.provider] ?? null;
      const va = aLatency ? ((aLatency[sortKey] as number) ?? 0) : 0;
      const vb = bLatency ? ((bLatency[sortKey] as number) ?? 0) : 0;
      return sortDir === "desc" ? vb - va : va - vb;
    }
    const va = (a[sortKey] as number) ?? 0;
    const vb = (b[sortKey] as number) ?? 0;
    return sortDir === "desc" ? vb - va : va - vb;
  });

  // Group models by provider
  const modelsByProvider = new Map<string, ModelStat[]>();
  for (const m of data?.models ?? []) {
    if (!modelsByProvider.has(m.provider)) modelsByProvider.set(m.provider, []);
    modelsByProvider.get(m.provider)!.push(m);
  }

  // Sort helper icon
  const SortIcon = ({ column }: { column: SortKey }) => {
    if (sortKey !== column) return null;
    return (
      <span className="material-symbols-outlined text-[14px] ml-1 align-middle text-primary-text">
        {sortDir === "desc" ? "arrow_downward" : "arrow_upward"}
      </span>
    );
  };

  if (!data && !error) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <div className="text-center">
          <div className="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
          <p className="text-text-muted mt-4">{t("loading")}</p>
        </div>
      </div>
    );
  }

  if (error && !data) {
    return (
      <div>
        <div className="bg-error/10 border border-error/30 rounded-card p-6 text-center">
          <span className="material-symbols-outlined text-error text-[32px] mb-2">error</span>
          <p className="text-error">{t("loadFailed", { error })}</p>
          <button
            onClick={fetchData}
            className="mt-4 px-4 py-2 rounded-control border border-primary/30 bg-primary/10 text-primary-text text-sm hover:bg-primary/20 transition-colors"
          >
            {t("retry")}
          </button>
        </div>
      </div>
    );
  }

  const rateClass = (rate: number) =>
    rate >= 99 ? "text-success" : rate >= 95 ? "text-warning" : "text-error";

  return (
    <div>
      <RefreshBar
        onRefresh={fetchData}
        label={t("refresh")}
        updated={lastRefresh ? t("updated", { time: lastRefresh.toLocaleTimeString() }) : undefined}
      />

      <StatGrid className="mt-3">
        <Stat icon="analytics" label={t("totalRequests")} value={formatNumber(totalRequests)} />
        <Stat icon="timer" label={t("avgLatency")} value={formatLatency(avgLatency)} />
        <Stat
          icon="check_circle"
          label={t("successRate")}
          value={successRate(totalSuccessful, totalRequests)}
        />
        <Stat icon="dns" label={t("activeProviders")} value={String(activeProviders)} />
      </StatGrid>

      <GroupHead title={t("providerBreakdown")} count={activeProviders || undefined} />
      {/* A phone gets a row per provider (press it for its models); the table is for 640 px and wider. */}
      <Rows className="sm:hidden">
        {sortedProviders.length === 0 && (
          <p className="px-4 py-6 text-center text-sm text-text-muted">{t("noProviderData")}</p>
        )}
        {sortedProviders.map((p) => {
          const models = modelsByProvider.get(p.provider) ?? [];
          const isExpanded = expandedProvider === p.provider;
          const rate = p.totalRequests > 0 ? (p.successfulRequests / p.totalRequests) * 100 : 0;
          const tool = data?.toolLatency?.[p.provider];
          const body = (
            <>
              <span className="flex items-center justify-between gap-3">
                <span className="min-w-0 break-words text-[13.5px] font-[550] text-text-main">
                  {resolveProviderName(p.provider, nodeMap)}
                </span>
                <span className={`shrink-0 text-[13.5px] font-semibold tabular-nums ${rateClass(rate)}`}>
                  {rate.toFixed(1)}%
                </span>
              </span>
              <dl className="mt-1.5 grid grid-cols-2 gap-x-4 gap-y-0.5 text-xs">
                <dt className="text-text-muted">{t("requests")}</dt>
                <dd className="text-end tabular-nums">{formatNumber(p.totalRequests)}</dd>
                <dt className="text-text-muted">{t("success")}</dt>
                <dd className="text-end tabular-nums">{formatNumber(p.successfulRequests)}</dd>
                <dt className="text-text-muted">{t("avgLatency")}</dt>
                <dd className="text-end tabular-nums">{formatLatency(p.avgLatencyMs)}</dd>
                <dt className="text-text-muted">{t("tokensIn")}</dt>
                <dd className="text-end tabular-nums">{formatNumber(p.totalTokensIn)}</dd>
                <dt className="text-text-muted">{t("tokensOut")}</dt>
                <dd className="text-end tabular-nums">{formatNumber(p.totalTokensOut)}</dd>
                <dt className="text-text-muted">{t("ttftAfterTool")}</dt>
                <dd className="text-end tabular-nums">{formatLatency(tool?.avgTtftAfterToolMs ?? null)}</dd>
                <dt className="text-text-muted">{t("gapAfterTool")}</dt>
                <dd className="text-end tabular-nums">{formatLatency(tool?.avgGapAfterToolMs ?? null)}</dd>
              </dl>
            </>
          );
          return (
            <div key={p.provider} data-easy="row">
              {models.length > 0 ? (
                <button
                  type="button"
                  aria-expanded={isExpanded}
                  onClick={() => setExpandedProvider(isExpanded ? null : p.provider)}
                  className="flex min-h-14 w-full cursor-pointer items-center gap-3 px-4 py-3 text-start hover:bg-surface-2"
                >
                  <span className="min-w-0 flex-1">{body}</span>
                  <span
                    className={`material-symbols-outlined shrink-0 text-[18px] text-text-muted transition-transform ${isExpanded ? "rotate-90" : ""}`}
                    aria-hidden="true"
                  >
                    chevron_right
                  </span>
                </button>
              ) : (
                <div className="px-4 py-3">{body}</div>
              )}
              {isExpanded && models.length > 0 && (
                <div className="border-t border-border bg-surface-2 px-4 py-2">
                  {models.map((m) => {
                    const mRate = m.requests > 0 ? (m.successfulRequests / m.requests) * 100 : 0;
                    return (
                      <div key={m.model} className="py-2 [&+&]:border-t [&+&]:border-border">
                        <p className="break-all font-mono text-xs text-text-main">{m.model}</p>
                        <p className="mt-0.5 text-xs text-text-muted">
                          {formatNumber(m.requests)} {t("requests")} · {formatNumber(m.successfulRequests)}{" "}
                          {t("success")} ·{" "}
                          <span className={rateClass(mRate)}>{mRate.toFixed(1)}%</span> ·{" "}
                          {formatLatency(m.avgLatencyMs)}
                        </p>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </Rows>
      <ScrollX className="hidden rounded-card bg-surface p-2 shadow-[var(--shadow-1)] sm:block">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border">
                <th className="text-left py-2 px-3 text-text-muted font-medium">{t("provider")}</th>
                <th
                  className="text-right py-2 px-3 text-text-muted font-medium cursor-pointer hover:text-text-main transition-colors select-none"
                  onClick={() => handleSort("totalRequests")}
                >
                  {t("requests")} <SortIcon column="totalRequests" />
                </th>
                <th
                  className="text-right py-2 px-3 text-text-muted font-medium cursor-pointer hover:text-text-main transition-colors select-none"
                  onClick={() => handleSort("successfulRequests")}
                >
                  {t("success")} <SortIcon column="successfulRequests" />
                </th>
                <th className="text-right py-2 px-3 text-text-muted font-medium">{t("rate")}</th>
                <th
                  className="text-right py-2 px-3 text-text-muted font-medium cursor-pointer hover:text-text-main transition-colors select-none"
                  onClick={() => handleSort("avgLatencyMs")}
                >
                  {t("avgLatency")} <SortIcon column="avgLatencyMs" />
                </th>
                <th
                  className="text-right py-2 px-3 text-text-muted font-medium cursor-pointer hover:text-text-main transition-colors select-none"
                  onClick={() => handleSort("totalTokensIn")}
                >
                  {t("tokensIn")} <SortIcon column="totalTokensIn" />
                </th>
                <th
                  className="text-right py-2 px-3 text-text-muted font-medium cursor-pointer hover:text-text-main transition-colors select-none"
                  onClick={() => handleSort("totalTokensOut")}
                >
                  {t("tokensOut")} <SortIcon column="totalTokensOut" />
                </th>
                <th
                  className="text-right py-2 px-3 text-text-muted font-medium cursor-pointer hover:text-text-main transition-colors select-none"
                  onClick={() => handleSort("avgTtftAfterToolMs")}
                >
                  {t("ttftAfterTool")} <SortIcon column="avgTtftAfterToolMs" />
                </th>
                <th
                  className="text-right py-2 px-3 text-text-muted font-medium cursor-pointer hover:text-text-main transition-colors select-none"
                  onClick={() => handleSort("avgGapAfterToolMs")}
                >
                  {t("gapAfterTool")} <SortIcon column="avgGapAfterToolMs" />
                </th>
                <th className="py-2 px-3 w-8" />
              </tr>
            </thead>
            <tbody>
              {sortedProviders.map((p) => {
                const isExpanded = expandedProvider === p.provider;
                const models = modelsByProvider.get(p.provider) ?? [];
                const rate =
                  p.totalRequests > 0 ? (p.successfulRequests / p.totalRequests) * 100 : 0;
                return (
                  <Fragment key={p.provider}>
                    <tr
                      className="border-b border-border/50 hover:bg-surface/50 transition-colors cursor-pointer"
                      onClick={() =>
                        setExpandedProvider(
                          isExpanded ? null : models.length > 0 ? p.provider : null
                        )
                      }
                    >
                      <td className="py-2.5 px-3 font-medium text-text-main">
                        {resolveProviderName(p.provider, nodeMap)}
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums text-text-main">
                        {formatNumber(p.totalRequests)}
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums text-text-main">
                        {formatNumber(p.successfulRequests)}
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums">
                        <span
                          className={
                            rate >= 99 ? "text-success" : rate >= 95 ? "text-warning" : "text-error"
                          }
                        >
                          {rate.toFixed(1)}%
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums text-text-main">
                        {formatLatency(p.avgLatencyMs)}
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums text-text-muted">
                        {formatNumber(p.totalTokensIn)}
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums text-text-muted">
                        {formatNumber(p.totalTokensOut)}
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums text-text-main">
                        {formatLatency(data?.toolLatency?.[p.provider]?.avgTtftAfterToolMs ?? null)}
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums text-text-main">
                        {formatLatency(data?.toolLatency?.[p.provider]?.avgGapAfterToolMs ?? null)}
                      </td>
                      <td className="py-2.5 px-3 text-center">
                        {models.length > 0 && (
                          <span
                            className={`material-symbols-outlined text-[16px] text-text-muted transition-transform ${
                              isExpanded ? "rotate-90" : ""
                            }`}
                          >
                            chevron_right
                          </span>
                        )}
                      </td>
                    </tr>
                    {isExpanded && models.length > 0 && (
                      <tr key={`${p.provider}-models`}>
                        <td colSpan={10} className="p-0">
                          <div className="bg-black/[0.02] dark:bg-white/[0.02] border-b border-border/30">
                            <table className="w-full text-xs">
                              <thead>
                                <tr className="text-text-muted">
                                  <th className="text-left py-1.5 px-6 pl-12 font-medium">
                                    {t("model")}
                                  </th>
                                  <th className="text-right py-1.5 px-3 font-medium">
                                    {t("requests")}
                                  </th>
                                  <th className="text-right py-1.5 px-3 font-medium">
                                    {t("success")}
                                  </th>
                                  <th className="text-right py-1.5 px-3 font-medium">
                                    {t("rate")}
                                  </th>
                                  <th className="text-right py-1.5 px-3 font-medium">
                                    {t("avgLatency")}
                                  </th>
                                  <th className="px-3 w-8" />
                                </tr>
                              </thead>
                              <tbody>
                                {models.map((m) => {
                                  const mRate =
                                    m.requests > 0 ? (m.successfulRequests / m.requests) * 100 : 0;
                                  return (
                                    <tr key={m.model} className="border-t border-border/20">
                                      <td className="py-1.5 px-6 pl-12 font-mono text-text-main">
                                        {m.model}
                                      </td>
                                      <td className="py-1.5 px-3 text-right tabular-nums text-text-main">
                                        {formatNumber(m.requests)}
                                      </td>
                                      <td className="py-1.5 px-3 text-right tabular-nums text-text-main">
                                        {formatNumber(m.successfulRequests)}
                                      </td>
                                      <td className="py-1.5 px-3 text-right tabular-nums">
                                        <span
                                          className={
                                            mRate >= 99
                                              ? "text-success"
                                              : mRate >= 95
                                                ? "text-warning"
                                                : "text-error"
                                          }
                                        >
                                          {mRate.toFixed(1)}%
                                        </span>
                                      </td>
                                      <td className="py-1.5 px-3 text-right tabular-nums text-text-main">
                                        {formatLatency(m.avgLatencyMs)}
                                      </td>
                                      <td className="px-3 w-8" />
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
              {sortedProviders.length === 0 && (
                <tr>
                  <td colSpan={10} className="py-8 text-center text-text-muted">
                    {t("noProviderData")}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </ScrollX>

      {/* In-Memory Metrics */}
      {data?.comboMetrics && Object.keys(data.comboMetrics).length > 0 && (
        <>
          <GroupHead title={t("comboMetrics")} />
          <p className="-mt-1 mb-2.5 text-xs text-text-muted">{t("comboMetricsDescription")}</p>
          <Rows className="sm:hidden">
            {Object.entries(data.comboMetrics).map(([name, m]: [string, any]) => (
              <div key={name} data-easy="row" className="px-4 py-3">
                <p className="break-words text-[13.5px] font-[550] text-text-main">{name}</p>
                <dl className="mt-1.5 grid grid-cols-2 gap-x-4 gap-y-0.5 text-xs">
                  <dt className="text-text-muted">{t("requests")}</dt>
                  <dd className="text-end tabular-nums">
                    {formatNumber(m.requestCount ?? m.totalRequests ?? 0)}
                  </dd>
                  <dt className="text-text-muted">{t("avgTtft")}</dt>
                  <dd className="text-end tabular-nums">{formatLatency(m.avgTtft ?? m.ttftMs ?? null)}</dd>
                  <dt className="text-text-muted">{t("avgTotal")}</dt>
                  <dd className="text-end tabular-nums">
                    {formatLatency(m.avgLatencyMs ?? m.avgLatency ?? m.avgTotalMs ?? null)}
                  </dd>
                  <dt className="text-text-muted">{t("success")}</dt>
                  <dd className="text-end tabular-nums">
                    {typeof m.successRate === "number" ? `${m.successRate.toFixed(1)}%` : "—"}
                  </dd>
                </dl>
              </div>
            ))}
          </Rows>
          <ScrollX className="hidden rounded-card bg-surface p-2 shadow-[var(--shadow-1)] sm:block">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border">
                  <th className="text-left py-2 px-3 text-text-muted font-medium">{t("combo")}</th>
                  <th className="text-right py-2 px-3 text-text-muted font-medium">
                    {t("requests")}
                  </th>
                  <th className="text-right py-2 px-3 text-text-muted font-medium">
                    {t("avgTtft")}
                  </th>
                  <th className="text-right py-2 px-3 text-text-muted font-medium">
                    {t("avgTotal")}
                  </th>
                  <th className="text-right py-2 px-3 text-text-muted font-medium">
                    {t("success")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(data.comboMetrics).map(([name, m]: [string, any]) => (
                  <tr
                    key={name}
                    className="border-b border-border/50 hover:bg-surface/50 transition-colors"
                  >
                    <td className="py-2 px-3 font-medium text-text-main">{name}</td>
                    <td className="py-2 px-3 text-right tabular-nums text-text-main">
                      {formatNumber(m.requestCount ?? m.totalRequests ?? 0)}
                    </td>
                    <td className="py-2 px-3 text-right tabular-nums text-text-main">
                      {formatLatency(m.avgTtft ?? m.ttftMs ?? null)}
                    </td>
                    <td className="py-2 px-3 text-right tabular-nums text-text-main">
                      {formatLatency(m.avgLatencyMs ?? m.avgLatency ?? m.avgTotalMs ?? null)}
                    </td>
                    <td className="py-2 px-3 text-right tabular-nums text-text-main">
                      {typeof m.successRate === "number" ? `${m.successRate.toFixed(1)}%` : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollX>
        </>
      )}

      {/* Telemetry Phase Breakdown */}
      {data?.telemetry && Object.keys(data.telemetry).length > 0 && (
        <>
          <GroupHead title={t("requestTelemetry")} />
          <p className="-mt-1 mb-2.5 text-xs text-text-muted">{t("requestTelemetryDescription")}</p>
          <StatGrid wideCols={3}>
            {Object.entries(data.telemetry).map(([key, val]: [string, any]) => {
              if (val == null || typeof val === "object") return null;
              return (
                <Stat
                  key={key}
                  label={
                    <span className="first-letter:uppercase">
                      {t.has(`telemetryLabels.${key}`)
                        ? t(`telemetryLabels.${key}`)
                        : key.replace(/([A-Z])/g, " $1").replace(/_/g, " ")}
                    </span>
                  }
                  value={typeof val === "number" ? formatNumber(val) : String(val)}
                />
              );
            })}
          </StatGrid>
        </>
      )}
    </div>
  );
}
