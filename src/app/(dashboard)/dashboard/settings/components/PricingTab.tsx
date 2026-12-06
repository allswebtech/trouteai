"use client";

import { confirmDialog } from "@/shared/components/ConfirmDialog";

import { useState, useEffect, useCallback, useMemo } from "react";
import { Button } from "@/shared/components";
import { Fold, GroupHead, Row, Rows, Stat, StatGrid } from "@/shared/components/easy";
import ProviderIcon from "@/shared/components/ProviderIcon";
import { useTranslations } from "next-intl";
import { compareTr, matchesSearch } from "@/shared/utils/turkishText";

type CoverageFilter = "all" | "lt50" | "gte50lt100" | "full";
type AuthFilter = "all" | "oauth" | "apikey" | "unknown";
type SortKey = "modelsDesc" | "coverageDesc" | "coverageAsc" | "nameAsc";

const INITIAL_VISIBLE = 20;
const VISIBLE_INCREMENT = 30;

const PRICING_FIELDS = ["input", "output", "cached", "reasoning", "cache_creation"] as const;
const FIELD_LABEL_KEYS: Record<(typeof PRICING_FIELDS)[number], string> = {
  input: "input",
  output: "output",
  cached: "cached",
  reasoning: "reasoning",
  cache_creation: "cacheCreation",
};

type PricingField = (typeof PRICING_FIELDS)[number];
type PricingSource = "default" | "litellm" | "modelsDev" | "user";

interface SyncStatus {
  enabled: boolean;
  lastSync: string | null;
  lastSyncModelCount: number;
  nextSync: string | null;
  intervalMs: number;
  sources: string[];
}

interface PricingCatalogModel {
  id: string;
  name: string;
  custom?: boolean;
}

interface PricingCatalogProvider {
  id: string;
  alias: string;
  authType: string;
  format: string;
  modelCount: number;
  models: PricingCatalogModel[];
}

function getSourceTone(source: PricingSource): string {
  switch (source) {
    case "user":
      return "bg-warning/15 text-warning border border-warning/25";
    case "modelsDev":
      return "bg-primary/15 text-primary-text border border-primary/25";
    case "litellm":
      return "bg-success/15 text-success border border-success/25";
    default:
      return "bg-bg-subtle text-text-muted border border-border/40";
  }
}

export default function PricingTab() {
  const [catalog, setCatalog] = useState<Record<string, PricingCatalogProvider>>({});
  const [pricingData, setPricingData] = useState<
    Record<string, Record<string, Record<string, number>>>
  >({});
  const [pricingSources, setPricingSources] = useState<
    Record<string, Record<string, PricingSource>>
  >({});
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [selectedProvider, setSelectedProvider] = useState<string | null>(null);
  const [expandedProviders, setExpandedProviders] = useState<Set<string>>(new Set());
  const [searchQuery, setSearchQuery] = useState("");
  const [coverageFilter, setCoverageFilter] = useState<CoverageFilter>("all");
  const [authFilter, setAuthFilter] = useState<AuthFilter>("all");
  const [sortKey, setSortKey] = useState<SortKey>("modelsDesc");
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE);
  const [editedProviders, setEditedProviders] = useState<Set<string>>(new Set());
  const [statusMessage, setStatusMessage] = useState<{
    tone: "success" | "error" | "info";
    message: string;
  } | null>(null);
  const t = useTranslations("settings");

  const showStatus = useCallback((tone: "success" | "error" | "info", message: string) => {
    setStatusMessage({ tone, message });
    window.setTimeout(() => setStatusMessage(null), 4000);
  }, []);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [catalogRes, pricingRes, syncRes] = await Promise.all([
        fetch("/api/pricing/models"),
        fetch("/api/pricing?includeSources=1"),
        fetch("/api/pricing/sync"),
      ]);

      if (catalogRes.ok) {
        setCatalog((await catalogRes.json()) as Record<string, PricingCatalogProvider>);
      }

      if (pricingRes.ok) {
        const pricingPayload = (await pricingRes.json()) as {
          pricing?: Record<string, Record<string, Record<string, number>>>;
          sourceMap?: Record<string, Record<string, PricingSource>>;
        };
        setPricingData(pricingPayload.pricing || {});
        setPricingSources(pricingPayload.sourceMap || {});
      }

      if (syncRes.ok) {
        setSyncStatus((await syncRes.json()) as SyncStatus);
      }
    } catch (error) {
      console.error("Failed to load pricing data:", error);
      showStatus("error", t("pricingLoadFailed"));
    } finally {
      setLoading(false);
    }
  }, [showStatus, t]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const allProviders = useMemo(() => {
    return Object.entries(catalog)
      .map(([alias, info]) => ({
        ...info,
        alias,
        pricedModels: pricingData[alias] ? Object.keys(pricingData[alias]).length : 0,
      }))
      .sort((left, right) => right.modelCount - left.modelCount);
  }, [catalog, pricingData]);

  const filteredProviders = useMemo(() => {
    const providerMatchesSearch = (provider: (typeof allProviders)[number]) => {
      if (!searchQuery.trim()) return true;
      return (
        matchesSearch(provider.alias, searchQuery) ||
        matchesSearch(provider.id, searchQuery) ||
        provider.models.some(
          (model) => matchesSearch(model.id, searchQuery) || matchesSearch(model.name, searchQuery)
        )
      );
    };
    const coveragePct = (p: (typeof allProviders)[number]) =>
      p.modelCount > 0 ? (p.pricedModels / p.modelCount) * 100 : 0;
    const matchesCoverage = (p: (typeof allProviders)[number]) => {
      if (coverageFilter === "all") return true;
      const pct = coveragePct(p);
      if (coverageFilter === "lt50") return pct < 50;
      if (coverageFilter === "gte50lt100") return pct >= 50 && pct < 100;
      return pct >= 100;
    };
    const matchesAuth = (p: (typeof allProviders)[number]) => {
      if (authFilter === "all") return true;
      const auth = (p.authType || "unknown").toLowerCase();
      return (
        auth === authFilter || (authFilter === "unknown" && !["oauth", "apikey"].includes(auth))
      );
    };

    const filtered = allProviders.filter(
      (p) => providerMatchesSearch(p) && matchesCoverage(p) && matchesAuth(p)
    );

    // Sort
    const sorted = [...filtered];
    switch (sortKey) {
      case "modelsDesc":
        sorted.sort((a, b) => b.modelCount - a.modelCount);
        break;
      case "coverageDesc":
        sorted.sort((a, b) => coveragePct(b) - coveragePct(a));
        break;
      case "coverageAsc":
        sorted.sort((a, b) => coveragePct(a) - coveragePct(b));
        break;
      case "nameAsc":
        sorted.sort((a, b) => compareTr(a.alias, b.alias));
        break;
    }
    return sorted;
  }, [allProviders, searchQuery, coverageFilter, authFilter, sortKey]);

  const authCounts = useMemo(() => {
    const counts = { oauth: 0, apikey: 0, unknown: 0 };
    for (const p of allProviders) {
      const auth = (p.authType || "unknown").toLowerCase();
      if (auth === "oauth") counts.oauth += 1;
      else if (auth === "apikey") counts.apikey += 1;
      else counts.unknown += 1;
    }
    return counts;
  }, [allProviders]);

  const coverageGapCount = useMemo(
    () => allProviders.filter((p) => p.modelCount > 0 && p.pricedModels / p.modelCount < 1).length,
    [allProviders]
  );

  // Reset visible count when filters change
  useEffect(() => {
    setVisibleCount(INITIAL_VISIBLE);
  }, [searchQuery, coverageFilter, authFilter, sortKey]);

  const stats = useMemo(() => {
    const totalModels = allProviders.reduce((sum, provider) => sum + provider.modelCount, 0);
    const pricedCount = Object.values(pricingData).reduce(
      (sum, models) => sum + Object.keys(models).length,
      0
    );
    const overriddenCount = Object.values(pricingSources).reduce(
      (sum, models) => sum + Object.values(models).filter((source) => source === "user").length,
      0
    );
    return {
      providers: allProviders.length,
      totalModels,
      pricedCount,
      overriddenCount,
    };
  }, [allProviders, pricingData, pricingSources]);

  const displayProviders = useMemo(() => {
    const base = selectedProvider
      ? filteredProviders.filter((provider) => provider.alias === selectedProvider)
      : filteredProviders;
    return base.slice(0, visibleCount);
  }, [filteredProviders, selectedProvider, visibleCount]);

  const totalFiltered = selectedProvider
    ? filteredProviders.filter((provider) => provider.alias === selectedProvider).length
    : filteredProviders.length;

  const formatSyncDate = useCallback(
    (value: string | null) => {
      if (!value) return t("never");
      try {
        return new Intl.DateTimeFormat(undefined, {
          dateStyle: "medium",
          timeStyle: "short",
        }).format(new Date(value));
      } catch {
        return value;
      }
    },
    [t]
  );

  const getSourceLabel = useCallback(
    (source: PricingSource) => {
      switch (source) {
        case "user":
          return t("pricingSourceUser");
        case "modelsDev":
          return t("pricingSourceModelsDev");
        case "litellm":
          return t("pricingSourceLiteLLM");
        default:
          return t("pricingSourceDefault");
      }
    },
    [t]
  );

  const toggleProvider = useCallback((alias: string) => {
    setExpandedProviders((previous) => {
      const next = new Set(previous);
      if (next.has(alias)) {
        next.delete(alias);
      } else {
        next.add(alias);
      }
      return next;
    });
  }, []);

  const handlePricingChange = useCallback(
    (provider: string, model: string, field: PricingField, value: string) => {
      const numValue = Number.parseFloat(value);
      if (Number.isNaN(numValue) || numValue < 0) return;

      setPricingData((previous) => {
        const next = { ...previous };
        if (!next[provider]) next[provider] = {};
        if (!next[provider][model]) {
          next[provider][model] = {
            input: 0,
            output: 0,
            cached: 0,
            reasoning: 0,
            cache_creation: 0,
          };
        }
        next[provider][model] = { ...next[provider][model], [field]: numValue };
        return next;
      });

      setEditedProviders((previous) => new Set(previous).add(provider));
    },
    []
  );

  const saveProvider = useCallback(
    async (providerAlias: string) => {
      setSaving(true);
      try {
        // A synced entry can carry more than the token prices (`mode`, per-image prices); the
        // save route accepts the five token prices only, so only those are sent.
        const models = Object.fromEntries(
          Object.entries(pricingData[providerAlias] || {}).map(([model, entry]) => [
            model,
            Object.fromEntries(
              Object.entries(entry).filter(([field]) =>
                (PRICING_FIELDS as readonly string[]).includes(field)
              )
            ),
          ])
        );
        const response = await fetch("/api/pricing", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ [providerAlias]: models }),
        });

        if (!response.ok) {
          const errorPayload = (await response.json().catch(() => ({}))) as { error?: string };
          throw new Error(errorPayload.error || t("saveFailed"));
        }

        setEditedProviders((previous) => {
          const next = new Set(previous);
          next.delete(providerAlias);
          return next;
        });
        await loadData();
        showStatus("success", t("pricingSavedProvider", { provider: providerAlias.toUpperCase() }));
      } catch (error: any) {
        showStatus(
          "error",
          t("pricingSaveFailedWithReason", {
            reason: error?.message || t("unknownError"),
          })
        );
      } finally {
        setSaving(false);
      }
    },
    [loadData, pricingData, showStatus, t]
  );

  const resetProvider = useCallback(
    async (providerAlias: string) => {
      if (
        !(await confirmDialog({
          message: t("resetPricingConfirm", { provider: providerAlias.toUpperCase() }),
        }))
      )
        return;

      try {
        const response = await fetch(`/api/pricing?provider=${providerAlias}`, {
          method: "DELETE",
        });

        if (!response.ok) {
          const errorPayload = (await response.json().catch(() => ({}))) as { error?: string };
          throw new Error(errorPayload.error || t("resetFailed"));
        }

        setEditedProviders((previous) => {
          const next = new Set(previous);
          next.delete(providerAlias);
          return next;
        });
        await loadData();
        showStatus("success", t("pricingResetProvider", { provider: providerAlias.toUpperCase() }));
      } catch (error: any) {
        showStatus(
          "error",
          t("pricingResetFailedWithReason", {
            reason: error?.message || t("unknownError"),
          })
        );
      }
    },
    [loadData, showStatus, t]
  );

  const triggerSync = useCallback(async () => {
    setSyncing(true);
    try {
      const response = await fetch("/api/pricing/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        success?: boolean;
        modelCount?: number;
        error?: string;
      };

      if (!response.ok || payload.success === false) {
        throw new Error(payload.error || t("pricingSyncFailed"));
      }

      await loadData();
      showStatus("success", t("pricingSyncSuccess", { count: payload.modelCount || 0 }));
    } catch (error: any) {
      showStatus(
        "error",
        t("pricingSyncFailedWithReason", {
          reason: error?.message || t("unknownError"),
        })
      );
    } finally {
      setSyncing(false);
    }
  }, [loadData, showStatus, t]);

  const clearSyncedPricing = useCallback(async () => {
    if (!(await confirmDialog({ message: t("clearSyncedPricingConfirm") }))) return;

    setSyncing(true);
    try {
      const response = await fetch("/api/pricing/sync", { method: "DELETE" });
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(payload.error || t("clearSyncedPricingFailed"));
      }

      await loadData();
      showStatus("info", t("clearSyncedPricingSuccess"));
    } catch (error: any) {
      showStatus(
        "error",
        t("clearSyncedPricingFailedWithReason", {
          reason: error?.message || t("unknownError"),
        })
      );
    } finally {
      setSyncing(false);
    }
  }, [loadData, showStatus, t]);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16">
        <div className="text-text-muted animate-pulse">{t("loadingPricing")}</div>
      </div>
    );
  }

  const coveragePct =
    stats.totalModels > 0 ? Math.round((stats.pricedCount / stats.totalModels) * 100) : 0;

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-text-muted">{t("modelPricingDesc")}</p>

      <StatGrid>
        <Stat label={t("providers")} value={stats.providers} />
        <Stat label={t("registry")} value={stats.totalModels} />
        <Stat label={t("priced")} value={stats.pricedCount} />
        <Stat label={t("pricingSourceUser")} value={stats.overriddenCount} />
      </StatGrid>

      <div className="rounded-card bg-surface px-4 py-3 shadow-[var(--shadow-1)]">
        <div className="mb-1 flex items-center justify-between text-xs text-text-muted">
          <span className="font-medium">
            {t("priced")} / {t("registry")}
          </span>
          <span className="tabular-nums font-semibold">{coveragePct}%</span>
        </div>
        <div className="h-2 overflow-hidden rounded-sm bg-surface-2">
          <div
            className={`h-full transition-[width] duration-300 ${
              coveragePct >= 90 ? "bg-success" : coveragePct >= 60 ? "bg-warning" : "bg-error"
            }`}
            style={{ width: `${Math.min(coveragePct, 100)}%` }}
          />
        </div>
      </div>

      <section>
        <GroupHead title={t("pricingSyncTitle")} />
        <Rows>
          <Row
            icon="sync"
            title={syncStatus?.enabled ? t("pricingAutoSyncEnabled") : t("pricingAutoSyncDisabled")}
            pill={{ kind: syncStatus?.enabled ? "ok" : "off", label: syncStatus?.enabled ? t("pricingSyncOn") : t("pricingSyncOff") }}
          />
          {(
            [
              [t("lastSync"), formatSyncDate(syncStatus?.lastSync || null)],
              [t("syncedModels"), String(syncStatus?.lastSyncModelCount || 0)],
              [t("nextSync"), formatSyncDate(syncStatus?.nextSync || null)],
            ] as const
          ).map(([label, value]) => (
            <div key={label} className="flex items-start justify-between gap-4 px-4 py-3 text-sm">
              <span className="text-text-muted">{label}</span>
              <span className="min-w-0 break-words text-right font-medium text-text-main">{value}</span>
            </div>
          ))}
          <div className="flex flex-wrap gap-2 px-4 py-3">
            <Button variant="secondary" size="md" onClick={() => void clearSyncedPricing()} loading={syncing}>
              {t("clearSyncedPricing")}
            </Button>
            <Button variant="primary" size="md" onClick={() => void triggerSync()} loading={syncing}>
              {syncing ? t("syncing") : t("syncNow")}
            </Button>
          </div>
        </Rows>
      </section>

      <Fold title={t("pricingHowCounted")}>
        <ul className="flex flex-col gap-1.5 text-sm text-text-muted">
          {(
            [
              "pricingDescInput",
              "pricingDescOutput",
              "pricingDescCached",
              "pricingDescReasoning",
              "pricingDescCacheWrite",
              "pricingDescFormula",
            ] as const
          ).map((key) => (
            <li key={key}>{t(key)}</li>
          ))}
        </ul>
      </Fold>

      {statusMessage && (
        <div
          className={`px-3 py-2 rounded-lg border text-sm ${
            statusMessage.tone === "success"
              ? "bg-success/10 border-success/20 text-success"
              : statusMessage.tone === "error"
                ? "bg-error/10 border-error/20 text-error"
                : "bg-primary/10 border-primary/20 text-primary-text"
          }`}
        >
          {statusMessage.message}
        </div>
      )}

      {/* Search + Filters */}
      <div className="flex flex-col gap-2">
        <div className="flex gap-2 items-center flex-wrap">
          <div className="relative flex-1 min-w-[260px]">
            <span className="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-text-muted text-lg">
              search
            </span>
            <input
              type="text"
              placeholder={t("searchProvidersModels")}
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              className="w-full pl-10 pr-3 py-2 bg-bg-base border border-border rounded-lg focus:outline-none focus:border-primary text-sm"
            />
          </div>

          <FilterSelect
            label={t("pricingCoverage")}
            value={coverageFilter}
            onChange={(v) => setCoverageFilter(v as CoverageFilter)}
            options={[
              { value: "all", label: `${t("pricingAll")} (${allProviders.length})` },
              { value: "lt50", label: "<50%" },
              { value: "gte50lt100", label: "50–99%" },
              { value: "full", label: "100%" },
            ]}
          />

          <FilterSelect
            label={t("pricingAuth")}
            value={authFilter}
            onChange={(v) => setAuthFilter(v as AuthFilter)}
            options={[
              { value: "all", label: t("pricingAll") },
              { value: "oauth", label: `OAuth (${authCounts.oauth})` },
              { value: "apikey", label: `API Key (${authCounts.apikey})` },
              {
                value: "unknown",
                label: `${t("pricingAuthUnknown")} (${authCounts.unknown})`,
              },
            ]}
          />

          <FilterSelect
            label={t("pricingSort")}
            value={sortKey}
            onChange={(v) => setSortKey(v as SortKey)}
            options={[
              { value: "modelsDesc", label: t("pricingMostModels") },
              { value: "coverageDesc", label: t("pricingHighestCoverage") },
              { value: "coverageAsc", label: t("pricingLowestCoverage") },
              { value: "nameAsc", label: t("pricingNameAscending") },
            ]}
          />
        </div>

        {/* Quick shortcuts */}
        <div className="flex items-center gap-2 flex-wrap text-[11px]">
          <button
            type="button"
            onClick={() => setCoverageFilter(coverageFilter === "lt50" ? "all" : "lt50")}
            className={`inline-flex min-h-11 items-center gap-1 px-3 rounded-md border text-xs transition-colors cursor-pointer ${
              coverageFilter === "lt50"
                ? "bg-warning/15 border-warning/30 text-warning"
                : "bg-bg-subtle border-border text-text-muted hover:text-text-main"
            }`}
          >
            <span className="material-symbols-outlined text-[14px]">warning</span>
            {t("pricingCoverageGaps")} ({coverageGapCount})
          </button>
          {(searchQuery ||
            coverageFilter !== "all" ||
            authFilter !== "all" ||
            sortKey !== "modelsDesc" ||
            selectedProvider) && (
            <button
              type="button"
              onClick={() => {
                setSearchQuery("");
                setCoverageFilter("all");
                setAuthFilter("all");
                setSortKey("modelsDesc");
                setSelectedProvider(null);
              }}
              className="inline-flex min-h-11 items-center gap-1 px-3 rounded-md border border-border bg-bg-subtle text-xs text-text-muted hover:text-text-main cursor-pointer"
            >
              <span className="material-symbols-outlined text-[14px]">close</span>
              {t("pricingClearFilters")}
            </button>
          )}
          <span className="text-text-muted ml-auto">
            {t("pricingShowingProviders", {
              visible: displayProviders.length,
              total: totalFiltered,
            })}
            {totalFiltered !== allProviders.length &&
              ` ${t("pricingFilteredFrom", { count: allProviders.length })}`}
          </span>
        </div>
      </div>

      {/* Provider list */}
      <div className="flex flex-col gap-2">
        {displayProviders.map((provider) => (
          <ProviderSection
            key={provider.alias}
            provider={provider}
            pricingData={pricingData[provider.alias] || {}}
            sourceMap={pricingSources[provider.alias] || {}}
            isExpanded={expandedProviders.has(provider.alias)}
            isEdited={editedProviders.has(provider.alias)}
            onToggle={() => toggleProvider(provider.alias)}
            onPricingChange={(model, field, value) =>
              handlePricingChange(provider.alias, model, field, value)
            }
            onSave={() => void saveProvider(provider.alias)}
            onReset={() => void resetProvider(provider.alias)}
            saving={saving}
            getSourceLabel={getSourceLabel}
          />
        ))}

        {displayProviders.length === 0 && (
          <div className="text-center py-12 text-text-muted">{t("noProvidersMatch")}</div>
        )}

        {visibleCount < totalFiltered && (
          <button
            type="button"
            onClick={() => setVisibleCount((c) => c + VISIBLE_INCREMENT)}
            className="mt-2 mx-auto min-h-11 px-4 rounded-md border border-border bg-bg-subtle hover:bg-surface-2 text-sm text-text-main cursor-pointer flex items-center gap-1.5"
          >
            <span className="material-symbols-outlined text-[16px]">expand_more</span>
            {t("pricingShowMoreProviders", {
              count: Math.min(VISIBLE_INCREMENT, totalFiltered - visibleCount),
              remaining: totalFiltered - visibleCount,
            })}
          </button>
        )}
      </div>
    </div>
  );
}

function FilterSelect({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: Array<{ value: string; label: string }>;
}) {
  return (
    <label className="flex items-center gap-1.5 text-xs text-text-muted">
      <span className="font-medium">{label}:</span>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="bg-bg-base border border-border rounded-md px-2 py-1.5 text-xs text-text-main cursor-pointer focus:outline-none focus:border-primary"
      >
        {options.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        ))}
      </select>
    </label>
  );
}

function ProviderSection({
  provider,
  pricingData,
  sourceMap,
  isExpanded,
  isEdited,
  onToggle,
  onPricingChange,
  onSave,
  onReset,
  saving,
  getSourceLabel,
}: {
  provider: PricingCatalogProvider;
  pricingData: Record<string, Record<string, number>>;
  sourceMap: Record<string, PricingSource>;
  isExpanded: boolean;
  isEdited: boolean;
  onToggle: () => void;
  onPricingChange: (model: string, field: PricingField, value: string) => void;
  onSave: () => void;
  onReset: () => void;
  saving: boolean;
  getSourceLabel: (source: PricingSource) => string;
}) {
  const t = useTranslations("settings");
  const tGlobal = useTranslations();
  const pricedCount = Object.keys(pricingData).length;
  const sourceCounts = Object.values(sourceMap).reduce(
    (counts, source) => {
      counts[source] = (counts[source] || 0) + 1;
      return counts;
    },
    { default: 0, litellm: 0, modelsDev: 0, user: 0 } as Record<PricingSource, number>
  );
  const authBadge =
    provider.authType === "oauth"
      ? tGlobal("providers.oauthLabel")
      : provider.authType === "apikey"
        ? tGlobal("providers.apiKeyLabel")
        : provider.authType;

  return (
    <div
      className={`overflow-hidden rounded-card shadow-[var(--shadow-1)] transition-colors ${
        isEdited ? "bg-warning-soft" : "bg-surface"
      }`}
    >
      <button
        onClick={onToggle}
        className="flex min-h-11 w-full flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-3 text-left transition-colors hover:bg-surface-2"
      >
        <div className="flex min-w-0 flex-1 basis-56 flex-wrap items-center gap-x-3 gap-y-1.5">
          <span
            className={`material-symbols-outlined text-lg text-text-muted transition-transform shrink-0 ${
              isExpanded ? "rotate-90" : ""
            }`}
          >
            chevron_right
          </span>
          <div className="w-7 h-7 rounded-md flex items-center justify-center overflow-hidden shrink-0 bg-bg-subtle">
            <ProviderIcon providerId={provider.id} size={28} type="color" />
          </div>
          <div className="flex min-w-0 items-center gap-2">
            <span className="break-words text-sm font-semibold">
              {provider.id.charAt(0).toUpperCase() + provider.id.slice(1)}
            </span>
            <span className="text-text-muted text-[11px] truncate">
              ({provider.alias.toUpperCase()})
            </span>
          </div>
          <span
            className={`px-1.5 py-0.5 text-[11px] rounded font-medium shrink-0 ${
              provider.authType === "oauth"
                ? "bg-primary/10 text-primary-text border border-primary/30"
                : provider.authType === "apikey"
                  ? "bg-primary/10 text-primary-text border border-primary/30"
                  : "bg-bg-subtle text-text-muted border border-border/40"
            }`}
          >
            {authBadge}
          </span>
          <span className="px-1.5 py-0.5 bg-bg-subtle text-text-muted text-[11px] rounded font-medium shrink-0">
            {provider.format}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-3 pl-[26px] wide:pl-0">
          {sourceCounts.user > 0 && (
            <span
              className="inline-flex items-center gap-1 text-[10px] font-semibold text-warning"
              title={`${sourceCounts.user} ${getSourceLabel("user")}`}
            >
              💎 {sourceCounts.user}
            </span>
          )}
          {isEdited && (
            <span className="text-warning text-[11px] font-semibold">{t("unsaved")}</span>
          )}
          <span className="text-text-muted text-[11px] tabular-nums hidden sm:inline">
            {pricedCount}/{provider.modelCount}
          </span>
          {(() => {
            const pct =
              provider.modelCount > 0 ? Math.round((pricedCount / provider.modelCount) * 100) : 0;
            const barColor = pct >= 100 ? "bg-success" : pct >= 50 ? "bg-warning" : "bg-error";
            const textColor =
              pct >= 100 ? "text-success" : pct >= 50 ? "text-warning" : "text-error";
            const icon = pct >= 100 ? "✓" : pct >= 50 ? "◐" : "⚠";
            return (
              <>
                <div className="w-20 h-1.5 bg-bg-subtle rounded-full overflow-hidden">
                  <div
                    className={`h-full ${barColor} rounded-full transition-all`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <span
                  className={`text-[11px] font-bold tabular-nums w-10 text-right ${textColor}`}
                  title={`${pricedCount}/${provider.modelCount} ${t("withPricing")}`}
                >
                  {pct}% {icon}
                </span>
              </>
            );
          })()}
        </div>
      </button>

      {isExpanded && (
        <div className="border-t border-border">
          <div className="flex flex-wrap items-center justify-between gap-2 bg-surface-2 px-4 py-2">
            <span className="text-xs text-text-muted">
              {provider.modelCount} {t("models")} • {pricedCount} {t("withPricing")}
            </span>
            <div className="flex items-center gap-2">
              <button
                onClick={(event) => {
                  event.stopPropagation();
                  onReset();
                }}
                className="min-h-11 cursor-pointer rounded-control border border-error/20 px-3 text-xs text-error transition-colors hover:bg-error/10"
              >
                {t("resetDefaults")}
              </button>
              <button
                onClick={(event) => {
                  event.stopPropagation();
                  onSave();
                }}
                disabled={saving || !isEdited}
                className="min-h-11 cursor-pointer rounded-control bg-primary px-3 text-xs text-on-primary transition-colors hover:bg-primary/90 disabled:opacity-40"
              >
                {saving ? t("saving") : t("saveProvider")}
              </button>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-xs text-text-muted bg-bg-subtle/30">
                <tr>
                  <th className="px-4 py-2 text-left font-semibold">{t("model")}</th>
                  {PRICING_FIELDS.map((field) => (
                    <th key={field} className="px-2 py-2 text-right font-semibold w-24">
                      {t(FIELD_LABEL_KEYS[field])}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border/50">
                {provider.models.map((model) => (
                  <ModelRow
                    key={model.id}
                    model={model}
                    pricing={pricingData[model.id]}
                    source={sourceMap[model.id] || "default"}
                    getSourceLabel={getSourceLabel}
                    onPricingChange={(field, value) => onPricingChange(model.id, field, value)}
                  />
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

function ModelRow({
  model,
  pricing,
  source,
  getSourceLabel,
  onPricingChange,
}: {
  model: PricingCatalogModel;
  pricing?: Record<string, number>;
  source: PricingSource;
  getSourceLabel: (source: PricingSource) => string;
  onPricingChange: (field: PricingField, value: string) => void;
}) {
  const t = useTranslations("settings");
  const hasPricing = Boolean(pricing && Object.values(pricing).some((value) => Number(value) > 0));

  return (
    <tr className="hover:bg-bg-hover/30 group">
      <td className="px-4 py-1.5">
        <div className="flex items-center gap-2">
          <span
            className={`w-1.5 h-1.5 rounded-full ${hasPricing ? "bg-success" : "bg-text-muted/30"}`}
          />
          <span className="font-medium text-xs">{model.name}</span>
          {model.custom && (
            <span className="px-1 py-0.5 text-[11px] font-medium bg-primary/10 text-primary-text border border-primary/30 rounded">
              {t("custom")}
            </span>
          )}
          <span className={`px-1.5 py-0.5 rounded text-[10px] ${getSourceTone(source)}`}>
            {getSourceLabel(source)}
          </span>
          <span className="text-text-muted text-[10px] opacity-0 group-hover:opacity-100 transition-opacity">
            {model.id}
          </span>
        </div>
      </td>
      {PRICING_FIELDS.map((field) => (
        <td key={field} className="px-2 py-1.5">
          <input
            type="number"
            step="0.01"
            min="0"
            value={pricing?.[field] || 0}
            onChange={(event) => onPricingChange(field, event.target.value)}
            className="w-full px-2 py-1 text-right text-xs bg-transparent border border-transparent hover:border-border focus:border-primary focus:bg-bg-base rounded transition-colors outline-none tabular-nums"
          />
        </td>
      ))}
    </tr>
  );
}
