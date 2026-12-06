"use client";

import { useState, useEffect, useRef } from "react";
import { Button, Input, ModelSelectField } from "@/shared/components";
import { Rows, GroupHead, SwitchRow, FieldBlock, Fold } from "@/shared/components/easy";
import { cn } from "@/shared/utils/cn";
import { matchesSearch } from "@/shared/utils/turkishText";
import FusionDefaultsFields from "./FusionDefaultsFields";
import {
  ROUTING_STRATEGIES,
  SETTINGS_FALLBACK_STRATEGY_VALUES,
} from "@/shared/constants/routingStrategies";
import { useTranslations } from "next-intl";

const STRATEGY_LABEL_FALLBACKS: Record<string, string> = {
  "context-relay": "Context Relay",
};

const LEGACY_COMBO_RESILIENCE_KEYS = new Set([
  "timeoutMs",
  "healthCheckEnabled",
  "healthCheckTimeoutMs",
]);
const ACCOUNT_FALLBACK_STRATEGIES = new Set<string>(SETTINGS_FALLBACK_STRATEGY_VALUES);
const MS_PER_SECOND = 1000;

function msToSeconds(value: unknown): number {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.round(ms / MS_PER_SECOND);
}

function msToOptionalSecondsInput(value: unknown): string {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return "";
  return String(Math.round(ms / MS_PER_SECOND));
}

function secondsInputToMs(value: string, maxSeconds: number): number {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.min(maxSeconds, Math.round(seconds)) * MS_PER_SECOND;
}

function secondsInputToOptionalMs(value: string, maxSeconds = 86400): number | undefined {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  return Math.min(maxSeconds, Math.round(seconds)) * MS_PER_SECOND;
}

function translateOrFallback(
  t: ReturnType<typeof useTranslations>,
  key: string,
  fallback: string
): string {
  return typeof t.has === "function" && t.has(key) ? t(key) : fallback;
}

function sanitizeComboRuntimeConfig(config?: Record<string, any> | null) {
  if (!config || typeof config !== "object") return {};
  return Object.fromEntries(
    Object.entries(config).filter(
      ([key, value]) =>
        value !== undefined && value !== null && !LEGACY_COMBO_RESILIENCE_KEYS.has(key)
    )
  );
}

function sanitizeProviderOverrides(overrides?: Record<string, any> | null) {
  if (!overrides || typeof overrides !== "object") return {};
  return Object.fromEntries(
    Object.entries(overrides).map(([providerId, config]) => [
      providerId,
      sanitizeComboRuntimeConfig(config),
    ])
  );
}

function toGlobalRoutingPatch(strategy: string | undefined, stickyRoundRobinLimit?: number) {
  const patch: Record<string, unknown> = {};
  if (strategy && ACCOUNT_FALLBACK_STRATEGIES.has(strategy)) {
    patch.fallbackStrategy = strategy;
  }
  if (strategy === "round-robin" && stickyRoundRobinLimit !== undefined) {
    patch.stickyRoundRobinLimit = stickyRoundRobinLimit;
  }
  return patch;
}

export default function ComboDefaultsTab() {
  const [comboDefaults, setComboDefaults] = useState<any>({
    strategy: "priority",
    maxRetries: 1,
    retryDelayMs: 2000,
    maxComboDepth: 3,
    trackMetrics: true,
    reasoningTokenBufferEnabled: true,
    handoffThreshold: 0.85,
    handoffModel: "",
    maxMessagesForSummary: 30,
    stickyRoundRobinLimit: 3,
    disableSessionStickiness: false,
    resetAwareQuotaCacheTtlMs: 0,
    resetAwareQuotaCacheMaxStaleMs: 0,
    zeroLatencyOptimizationsEnabled: false,
  });
  const [sessionAffinityTtlMs, setSessionAffinityTtlMs] = useState(0);
  const [promptCacheAffinityEnabled, setPromptCacheAffinityEnabled] = useState(true);
  const [providerOverrides, setProviderOverrides] = useState<any>({});
  const [availableProviders, setAvailableProviders] = useState<{ id: string; provider: string }[]>(
    []
  );
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [highlightedIdx, setHighlightedIdx] = useState(0);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ type: "success" | "error" | ""; message: string }>({
    type: "",
    message: "",
  });
  const t = useTranslations("settings");
  const tc = useTranslations("common");
  const tTerm = useTranslations("strategyTerms");
  const strategyOptions = ROUTING_STRATEGIES.map((strategy) => ({
    value: strategy.value,
    term: typeof tTerm.has === "function" && tTerm.has(strategy.value) ? tTerm(strategy.value) : "",
    label: translateOrFallback(
      t,
      strategy.labelKey,
      STRATEGY_LABEL_FALLBACKS[strategy.value] || strategy.value
    ),
    icon: strategy.icon,
  }));
  const numericSettings = [
    { key: "maxRetries", label: t("maxRetriesLabel"), min: 0, max: 5 },
    { key: "retryDelayMs", label: t("retryDelayLabel"), min: 500, max: 10000, step: 500 },
    { key: "maxComboDepth", label: t("maxNestingDepth"), min: 1, max: 10 },
  ];

  useEffect(() => {
    Promise.all([
      fetch("/api/settings/combo-defaults").then((res) => res.json()),
      fetch("/api/settings").then((res) => res.json()),
      fetch("/api/providers")
        .then((res) => res.json())
        .then((data: { connections?: any[] }) => {
          // The route answers { connections, total }, not a bare list.
          const providers = Array.isArray(data?.connections) ? data.connections : [];
          // Filter: include a provider only if at least one of its connections is active.
          // Disabled providers (all connections inactive) are excluded.
          const byProvider = new Map<string, any[]>();
          for (const p of providers) {
            if (!p.provider) continue;
            const list = byProvider.get(p.provider) || [];
            list.push(p);
            byProvider.set(p.provider, list);
          }
          const activeProviders = Array.from(byProvider.entries())
            .filter(([, conns]) => conns.some((c) => c.isActive !== false))
            .map(([name]) => name)
            .sort();
          setAvailableProviders(activeProviders.map((p) => ({ id: p, provider: p })));
        })
        .catch(() => {
          /* providers fetch is non-critical */
        }),
    ])
      .then(([comboData, settingsData]) => {
        setComboDefaults((prev) => ({
          ...prev,
          ...sanitizeComboRuntimeConfig(comboData.comboDefaults),
          strategy:
            comboData.comboDefaults?.strategy ?? settingsData.fallbackStrategy ?? prev.strategy,
          stickyRoundRobinLimit:
            settingsData.stickyRoundRobinLimit ??
            comboData.comboDefaults?.stickyRoundRobinLimit ??
            prev.stickyRoundRobinLimit,
          disableSessionStickiness:
            settingsData.disableSessionStickiness ??
            comboData.comboDefaults?.disableSessionStickiness ??
            prev.disableSessionStickiness,
        }));
        if (comboData.providerOverrides) {
          setProviderOverrides(sanitizeProviderOverrides(comboData.providerOverrides));
        }
        setSessionAffinityTtlMs(
          Number.isFinite(Number(settingsData.sessionAffinityTtlMs))
            ? Number(settingsData.sessionAffinityTtlMs)
            : 0
        );
        setPromptCacheAffinityEnabled(settingsData.promptCacheAffinityEnabled !== false);
      })
      .catch((err) => console.error("Failed to fetch combo defaults:", err));
  }, []);

  // Close dropdown on outside click
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setDropdownOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  const showStatus = (type: "success" | "error", message: string) => {
    setStatus({ type, message });
    setTimeout(() => setStatus({ type: "", message: "" }), 2500);
  };

  const syncGlobalRoutingSettings = async (patch: Record<string, unknown>) => {
    if (Object.keys(patch).length === 0) return;

    const res = await fetch("/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });

    if (!res.ok) {
      throw new Error("Failed to sync global routing settings");
    }
  };

  const saveComboDefaults = async () => {
    setSaving(true);
    try {
      const { stickyRoundRobinLimit, disableSessionStickiness, ...comboDefaultsPayload } =
        comboDefaults;
      const settingsPatch = {
        ...toGlobalRoutingPatch(comboDefaults.strategy, stickyRoundRobinLimit),
        sessionAffinityTtlMs,
        // Global session-stickiness opt-out — persisted top-level on settings
        // (mirrors stickyRoundRobinLimit) so combo.ts resolution reads settings.disableSessionStickiness.
        disableSessionStickiness: disableSessionStickiness === true,
        promptCacheAffinityEnabled,
      };

      const comboDefaultsRes = await fetch("/api/settings/combo-defaults", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          comboDefaults: sanitizeComboRuntimeConfig(comboDefaultsPayload),
          providerOverrides: sanitizeProviderOverrides(providerOverrides),
        }),
      });

      if (!comboDefaultsRes.ok) {
        throw new Error("Failed to save combo defaults");
      }

      await syncGlobalRoutingSettings(settingsPatch);
      showStatus("success", t("savedSuccessfully"));
    } catch (err) {
      console.error("Failed to save combo defaults:", err);
      showStatus("error", t("errorOccurred"));
    } finally {
      setSaving(false);
    }
  };

  const addProviderOverride = (name: string) => {
    const trimmed = name.trim().toLowerCase();
    if (!trimmed || providerOverrides[trimmed]) return;
    setProviderOverrides((prev) => ({ ...prev, [trimmed]: { maxRetries: 1 } }));
    setDropdownOpen(false);
    setSearchQuery("");
    setHighlightedIdx(0);
  };

  const removeProviderOverride = (provider: string) => {
    setProviderOverrides((prev) => {
      const copy = { ...prev };
      delete copy[provider];
      return copy;
    });
  };

  // Reorder a provider override by rebuilding the object in the new order.
  // direction: -1 = move up, +1 = move down
  const moveProviderOverride = (provider: string, direction: -1 | 1) => {
    setProviderOverrides((prev) => {
      const keys = Object.keys(prev);
      const idx = keys.indexOf(provider);
      if (idx < 0) return prev;
      const target = idx + direction;
      if (target < 0 || target >= keys.length) return prev;
      // Swap positions
      [keys[idx], keys[target]] = [keys[target], keys[idx]];
      // Rebuild object in new order
      const reordered: Record<string, any> = {};
      for (const k of keys) {
        reordered[k] = prev[k];
      }
      return reordered;
    });
  };

  // Filtered provider list — excludes already-added ones, filtered by search query
  const filteredProviders = availableProviders.filter(
    (p) => !providerOverrides[p.provider] && matchesSearch(p.provider, searchQuery)
  );

  const handleDropdownKeyDown = (e: React.KeyboardEvent) => {
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        setHighlightedIdx((prev) => Math.min(prev + 1, filteredProviders.length - 1));
        break;
      case "ArrowUp":
        e.preventDefault();
        setHighlightedIdx((prev) => Math.max(prev - 1, 0));
        break;
      case "Enter":
        e.preventDefault();
        if (filteredProviders[highlightedIdx]) {
          addProviderOverride(filteredProviders[highlightedIdx].provider);
        }
        break;
      case "Escape":
        e.preventDefault();
        setDropdownOpen(false);
        break;
    }
  };

  const tt = (key: string, fallback: string) => translateOrFallback(t, key, fallback);
  const tipSentences = [
    tt(
      "routingAdvancedGuideHint2",
      "Use Fill First for predictable account priority, Round Robin plus Sticky Limit for account batches, and P2C for latency resilience."
    ),
    t("comboDefaultsGuideHint1"),
    t("comboDefaultsGuideHint2"),
  ];
  const grid2 = "grid grid-cols-2 gap-3 px-4 py-3";
  const roundRobin = comboDefaults.strategy === "round-robin";

  return (
    <section>
      <GroupHead title={tt("comboDefaultsTitle", "Default Routing & Combo Settings")} />
      <Rows>
        {status.message && (
          <p
            data-easy="row"
            className={`px-4 py-2.5 text-[12.5px] font-medium ${
              status.type === "success" ? "text-success" : "text-error"
            }`}
          >
            {status.message}
          </p>
        )}
        <FieldBlock
          title={t("defaultStrategy")}
          sub={t("defaultStrategyDesc")}
        >
          <div
            role="radiogroup"
            aria-label={t("comboStrategyAria")}
            className="grid grid-cols-2 gap-2 wide:grid-cols-3"
          >
            {strategyOptions.map((s) => (
              <button
                key={s.value}
                type="button"
                role="radio"
                aria-checked={comboDefaults.strategy === s.value}
                onClick={async () => {
                  setComboDefaults((prev) => ({ ...prev, strategy: s.value }));
                  try {
                    await syncGlobalRoutingSettings(toGlobalRoutingPatch(s.value));
                  } catch (error) {
                    console.error("Failed to sync fallback strategy:", error);
                    showStatus("error", t("errorOccurred"));
                  }
                }}
                className={cn(
                  "flex min-h-11 flex-col items-center justify-center gap-0.5 rounded-control border px-2 py-2 text-center text-xs font-medium transition-all",
                  comboDefaults.strategy === s.value
                    ? "border-primary/50 bg-primary/5 text-primary-text ring-1 ring-primary/20"
                    : "border-border-strong text-text-muted hover:bg-surface-2"
                )}
              >
                <span className="flex items-center gap-1.5">
                  <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                    {s.icon}
                  </span>
                  {s.label}
                </span>
                {s.term && s.term.toLowerCase() !== s.label.toLowerCase() ? (
                  <span className="text-[10px] font-normal opacity-70">{s.term}</span>
                ) : null}
              </button>
            ))}
          </div>
        </FieldBlock>

        {roundRobin && (
          <FieldBlock title={t("stickyLimit")} sub={t("stickyLimitDesc")}>
            <Input
              type="number"
              min="1"
              max="10"
              value={comboDefaults.stickyRoundRobinLimit || 3}
              onChange={async (e) => {
                const nextLimit = parseInt(e.target.value) || 3;
                setComboDefaults((prev) => ({
                  ...prev,
                  stickyRoundRobinLimit: nextLimit,
                }));
                try {
                  await syncGlobalRoutingSettings({ stickyRoundRobinLimit: nextLimit });
                } catch (error) {
                  console.error("Failed to sync sticky round robin limit:", error);
                  showStatus("error", t("errorOccurred"));
                }
              }}
              className="w-28"
            />
          </FieldBlock>
        )}

        <FieldBlock
          title={t("comboRetriesGroup")}
          sub={tt(
            "targetTimeoutHint",
            "Combo targets inherit the current request timeout by default. Set a lower value here only when you want faster fallback."
          )}
        >
          <div className="grid grid-cols-2 gap-3">
            {numericSettings.map(({ key, label, min, max, step }) => (
              <Input
                key={key}
                label={label}
                type="number"
                min={min}
                max={max}
                step={step || 1}
                value={comboDefaults[key] ?? ""}
                onChange={(e) =>
                  setComboDefaults((prev) => ({ ...prev, [key]: parseInt(e.target.value) || 0 }))
                }
                className="text-sm"
              />
            ))}
            <Input
              label={tt("targetTimeout", "Target timeout (seconds)")}
              type="number"
              min={1}
              max={86400}
              step={1}
              value={msToOptionalSecondsInput(comboDefaults.targetTimeoutMs)}
              placeholder={tt("inheritRequestTimeout", "Inherit request timeout")}
              onChange={(e) =>
                setComboDefaults((prev) => ({
                  ...prev,
                  targetTimeoutMs: secondsInputToOptionalMs(e.target.value),
                }))
              }
              className="text-sm"
            />
          </div>
        </FieldBlock>

        <FieldBlock
          title={tt("sessionAffinityTitle", "Session affinity")}
          sub={tt(
            "sessionAffinityDesc",
            "Keeps one conversation on the same account for this many seconds, for any provider. 0 disables it."
          )}
        >
          <Input
            label={tt("sessionAffinityTtl", "Affinity TTL (seconds)")}
            type="number"
            min={0}
            max={86400}
            step={60}
            value={msToSeconds(sessionAffinityTtlMs)}
            onChange={(e) => setSessionAffinityTtlMs(secondsInputToMs(e.target.value, 86400))}
            className="text-sm"
          />
        </FieldBlock>

        <FieldBlock
          title={tt("resetAwareQuotaCacheTitle", "Reset-aware quota cache")}
          sub={tt(
            "resetAwareQuotaCacheDesc",
            "Caches quota telemetry for reset-aware ordering only. Quota preflight still protects requests. 0/0 keeps live fetching."
          )}
        >
          <div className="grid grid-cols-2 gap-3">
            <Input
              label={tt("resetAwareQuotaCacheTtl", "Fresh TTL (seconds)")}
              type="number"
              min={0}
              max={300}
              step={5}
              value={msToSeconds(comboDefaults.resetAwareQuotaCacheTtlMs)}
              onChange={(e) =>
                setComboDefaults((prev) => ({
                  ...prev,
                  resetAwareQuotaCacheTtlMs: secondsInputToMs(e.target.value, 300),
                }))
              }
              className="text-sm"
            />
            <Input
              label={tt("resetAwareQuotaCacheMaxStale", "Max stale (seconds)")}
              type="number"
              min={0}
              max={3600}
              step={30}
              value={msToSeconds(comboDefaults.resetAwareQuotaCacheMaxStaleMs)}
              onChange={(e) =>
                setComboDefaults((prev) => ({
                  ...prev,
                  resetAwareQuotaCacheMaxStaleMs: secondsInputToMs(e.target.value, 3600),
                }))
              }
              className="text-sm"
            />
          </div>
        </FieldBlock>

        {roundRobin && (
          <div data-easy="row" className={grid2}>
            <Input
              label={t("concurrencyPerModel")}
              type="number"
              min={1}
              max={20}
              value={comboDefaults.concurrencyPerModel ?? ""}
              placeholder="3"
              onChange={(e) =>
                setComboDefaults((prev) => ({
                  ...prev,
                  concurrencyPerModel: parseInt(e.target.value) || 0,
                }))
              }
              className="text-sm"
            />
            <Input
              label={t("queueTimeout")}
              type="number"
              min={1000}
              max={120000}
              step={1000}
              value={comboDefaults.queueTimeoutMs ?? ""}
              placeholder="30000"
              onChange={(e) =>
                setComboDefaults((prev) => ({
                  ...prev,
                  queueTimeoutMs: parseInt(e.target.value) || 0,
                }))
              }
              className="text-sm"
            />
            <Input
              label={t("queueDepth")}
              type="number"
              min={0}
              max={100}
              value={comboDefaults.queueDepth ?? ""}
              placeholder="20"
              onChange={(e) =>
                setComboDefaults((prev) => ({
                  ...prev,
                  queueDepth: parseInt(e.target.value) || 0,
                }))
              }
              className="text-sm"
            />
          </div>
        )}

        {comboDefaults.strategy === "context-relay" && (
          <div data-easy="row" className="grid grid-cols-1 gap-3 px-4 py-3">
            <Input
              label={tt("contextRelayHandoffThreshold", "Handoff Threshold")}
              type="number"
              min={0.5}
              max={0.94}
              step={0.01}
              value={comboDefaults.handoffThreshold ?? ""}
              placeholder="0.85"
              onChange={(e) =>
                setComboDefaults((prev) => ({
                  ...prev,
                  handoffThreshold: e.target.value ? Number(e.target.value) : undefined,
                }))
              }
              className="text-sm"
            />
            <Input
              label={tt("contextRelayMaxMessages", "Max Messages For Summary")}
              type="number"
              min={5}
              max={100}
              value={comboDefaults.maxMessagesForSummary ?? ""}
              placeholder="30"
              onChange={(e) =>
                setComboDefaults((prev) => ({
                  ...prev,
                  maxMessagesForSummary: e.target.value ? Number(e.target.value) : undefined,
                }))
              }
              className="text-sm"
            />
            <ModelSelectField
              label={tt("contextRelaySummaryModel", "Summary Model")}
              value={comboDefaults.handoffModel ?? ""}
              placeholder="codex/gpt-5.6-sol"
              onChange={(v) =>
                setComboDefaults((prev) => ({
                  ...prev,
                  handoffModel: v,
                }))
              }
              className="text-sm"
            />
            <p className="text-[12.5px] leading-snug text-text-muted">
              {tt(
                "contextRelayProviderNote",
                "Context Relay currently generates handoffs for Codex accounts and uses these values as global defaults for new or unconfigured combos."
              )}
            </p>
          </div>
        )}

        {comboDefaults.strategy === "fusion" && (
          <FusionDefaultsFields comboDefaults={comboDefaults} setComboDefaults={setComboDefaults} />
        )}

        <SwitchRow
          title={t("trackMetrics")}
          sub={t("trackMetricsDesc")}
          checked={comboDefaults.trackMetrics !== false}
          onChange={() =>
            setComboDefaults((prev) => ({ ...prev, trackMetrics: !prev.trackMetrics }))
          }
        />
        <SwitchRow
          title={tt("promptCacheAffinity", "Prompt-cache locality routing")}
          sub={tt(
            "promptCacheAffinityDesc",
            "Prefer the same provider account for matching prompt-cache keys while preserving health and quota failover."
          )}
          checked={promptCacheAffinityEnabled}
          onChange={() => setPromptCacheAffinityEnabled((enabled) => !enabled)}
        />
        <SwitchRow
          title={tt("reasoningTokenBuffer", "Reasoning token buffer")}
          sub={tt(
            "reasoningTokenBufferDesc",
            "Allow combo routing to add max_tokens headroom only for known reasoning models when the full buffer fits inside a known output cap."
          )}
          checked={comboDefaults.reasoningTokenBufferEnabled !== false}
          onChange={() =>
            setComboDefaults((prev) => ({
              ...prev,
              reasoningTokenBufferEnabled: prev.reasoningTokenBufferEnabled === false,
            }))
          }
        />
        <SwitchRow
          title={tt("zeroLatencyOptimizations", "Zero-latency optimizations")}
          sub={tt(
            "zeroLatencyOptimizationsDesc",
            "Opt in to hedging, predictive TTFT skips, and proactive fallback compression. Leave off to prevent these latency features from racing targets or compressing fallback requests."
          )}
          checked={comboDefaults.zeroLatencyOptimizationsEnabled === true}
          onChange={() =>
            setComboDefaults((prev) => ({
              ...prev,
              zeroLatencyOptimizationsEnabled: prev.zeroLatencyOptimizationsEnabled !== true,
            }))
          }
        />
        <SwitchRow
          title={tt("disableSessionStickiness", "Disable session stickiness")}
          sub={tt(
            "disableSessionStickinessDesc",
            "Round-robin and random combos rotate to a different connection on every request instead of pinning a whole conversation to one connection by the first-message hash. Leave off to preserve prompt-cache hits for multi-turn chats. Per-combo overrides take precedence."
          )}
          checked={comboDefaults.disableSessionStickiness === true}
          onChange={() =>
            setComboDefaults((prev) => ({
              ...prev,
              disableSessionStickiness: prev.disableSessionStickiness !== true,
            }))
          }
        />

        <div data-easy="row" className="px-4 py-3">
          <p className="text-[13.5px] font-[550] text-text-main">{t("providerOverrides")}</p>
          <p className="mt-0.5 text-[12.5px] leading-snug text-text-muted">
            {t("providerOverridesDesc")}
          </p>
        </div>
        {Object.entries(providerOverrides).map(
          ([provider, config]: [string, any], index: number) => {
            const last = index === Object.keys(providerOverrides).length - 1;
            const arrow = (dir: -1 | 1, disabled: boolean, icon: string, title: string) => (
              <button
                type="button"
                onClick={() => moveProviderOverride(provider, dir)}
                disabled={disabled}
                title={title}
                aria-label={title}
                className="easy-iconbtn inline-flex size-11 cursor-pointer items-center justify-center rounded-control text-text-muted hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                  {icon}
                </span>
              </button>
            );
            return (
              <div key={provider} data-easy="row" className="px-4 py-2">
                <span className="block break-all font-mono text-[13px] font-medium">
                  {provider}
                </span>
                <div className="flex flex-wrap items-center gap-1">
                  {arrow(-1, index === 0, "arrow_upward", t("moveUp"))}
                  {arrow(1, last, "arrow_downward", t("moveDown"))}
                  <Input
                    type="number"
                    min="0"
                    max="5"
                    value={config.maxRetries ?? 1}
                    onChange={(e) =>
                      setProviderOverrides((prev) => ({
                        ...prev,
                        [provider]: {
                          ...prev[provider],
                          maxRetries: parseInt(e.target.value) || 0,
                        },
                      }))
                    }
                    className="w-20"
                    aria-label={t("providerMaxRetriesAria", { provider })}
                  />
                  <span className="text-xs text-text-muted">{t("retries")}</span>
                  <button
                    type="button"
                    onClick={() => removeProviderOverride(provider)}
                    className="easy-iconbtn ms-auto inline-flex size-11 cursor-pointer items-center justify-center rounded-control text-error hover:bg-surface-2"
                    aria-label={t("removeProviderOverrideAria", { provider })}
                  >
                    <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                      close
                    </span>
                  </button>
                </div>
              </div>
            );
          }
        )}
        <div data-easy="row" className="relative px-4 py-3" ref={dropdownRef}>
          <button
            type="button"
            onClick={() => setDropdownOpen(!dropdownOpen)}
            className="flex min-h-11 w-full cursor-pointer items-center gap-2 rounded-control border border-border-strong bg-surface px-3 text-[13px] hover:bg-surface-2"
          >
            <span className="flex-1 text-left text-text-muted">
              {t("selectProviderPlaceholder") || "Select provider..."}
            </span>
            <span
              className="material-symbols-outlined text-[18px] transition-transform"
              style={{ transform: dropdownOpen ? "rotate(180deg)" : "none" }}
              aria-hidden="true"
            >
              expand_more
            </span>
          </button>

          {dropdownOpen && (
            <div className="absolute inset-x-4 z-50 mt-1 overflow-hidden rounded-control border border-border bg-surface shadow-lg">
              <div className="border-b border-border p-2">
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    setHighlightedIdx(0);
                  }}
                  className="min-h-[var(--tap)] w-full rounded-control border border-border-strong bg-transparent px-3 text-[16px] outline-none transition-colors focus:border-primary sm:text-sm"
                  placeholder={t("searchProviderPlaceholder") || "Search providers..."}
                  aria-label={t("searchProviderAria") || "Search providers"}
                  onKeyDown={handleDropdownKeyDown}
                  autoFocus
                />
              </div>
              <ul role="listbox" className="max-h-56 overflow-auto py-1">
                {filteredProviders.length === 0 ? (
                  <li className="px-3 py-3 text-center text-xs text-text-muted">
                    {availableProviders.filter((p) => !providerOverrides[p.provider]).length === 0
                      ? t("allProvidersAdded")
                      : t("noProvidersFound")}
                  </li>
                ) : (
                  filteredProviders.map((p, idx) => (
                    <li
                      key={p.provider}
                      role="option"
                      aria-selected={idx === highlightedIdx}
                      className={`flex min-h-11 cursor-pointer items-center px-3 text-[13px] transition-colors ${
                        idx === highlightedIdx ? "bg-surface-2 font-medium" : "hover:bg-surface-2"
                      }`}
                      onClick={() => addProviderOverride(p.provider)}
                      onMouseEnter={() => setHighlightedIdx(idx)}
                    >
                      {p.provider}
                    </li>
                  ))
                )}
              </ul>
            </div>
          )}
        </div>

        <div data-easy="row" className="px-4 py-3">
          <Button variant="primary" onClick={saveComboDefaults} loading={saving}>
            {t("saveComboDefaults")}
          </Button>
        </div>
      </Rows>
      <Fold title={t("comboTipsTitle")}>
        <ul className="list-disc space-y-1.5 ps-5 text-[12.5px] leading-snug text-text-muted">
          {tipSentences.map((tip) => (
            <li key={tip}>{tip}</li>
          ))}
        </ul>
      </Fold>
    </section>
  );
}
