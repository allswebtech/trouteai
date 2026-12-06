"use client";

import { type ReactNode, useCallback, useEffect, useState } from "react";
import { Card } from "@/shared/components";
import { Rows, GroupHead, FieldBlock } from "@/shared/components/easy";
import { useNotificationStore } from "@/store/notificationStore";
import { useTranslations } from "next-intl";
import AutoDisableCard from "./AutoDisableCard";
import ModelLockoutCard from "./ModelLockoutCard";
import { NumberField, BooleanField, SectionIntro, SaveRow, isChanged } from "./ResilienceFields";
import AdvancedSettingsGroup from "./AdvancedSettingsGroup";

type RequestQueueSettings = {
  autoEnableApiKeyProviders: boolean;
  requestsPerMinute: number;
  minTimeBetweenRequestsMs: number;
  concurrentRequests: number;
  maxWaitMs: number;
};

type ConnectionCooldownProfileSettings = {
  baseCooldownMs: number;
  useUpstreamRetryHints: boolean;
  // Optional / undefined when unset; the per-provider
  // default in src/shared/utils/providerHints.ts resolves at runtime.
  useUpstream429BreakerHints?: boolean;
  maxBackoffSteps: number;
};

type ProviderBreakerProfileSettings = {
  failureThreshold: number;
  degradationThreshold: number;
  resetTimeoutMs: number;
};

type WaitForCooldownSettings = {
  enabled: boolean;
  maxRetries: number;
  maxRetryWaitSec: number;
};

type ComboCooldownWaitSettings = {
  enabled: boolean;
  maxWaitMs: number;
  maxAttempts: number;
  budgetMs: number;
};

type QuotaShareConcurrencyLimitSettings = {
  enabled: boolean;
};

export type ProviderCooldownSettings = {
  enabled: boolean;
  minRetryCooldownMs: number;
  maxRetryCooldownMs: number;
};

type ResilienceResponse = {
  requestQueue: RequestQueueSettings;
  connectionCooldown: {
    oauth: ConnectionCooldownProfileSettings;
    apikey: ConnectionCooldownProfileSettings;
  };
  providerBreaker: {
    oauth: ProviderBreakerProfileSettings;
    apikey: ProviderBreakerProfileSettings;
  };
  waitForCooldown: WaitForCooldownSettings;
  comboCooldownWait: ComboCooldownWaitSettings;
  quotaShareConcurrencyLimit: QuotaShareConcurrencyLimitSettings;
  providerCooldown: ProviderCooldownSettings;
};

function toResilienceResponse(json: ResilienceResponse): ResilienceResponse {
  return {
    requestQueue: json.requestQueue,
    connectionCooldown: json.connectionCooldown,
    providerBreaker: json.providerBreaker,
    waitForCooldown: json.waitForCooldown,
    comboCooldownWait: json.comboCooldownWait,
    quotaShareConcurrencyLimit: json.quotaShareConcurrencyLimit,
    providerCooldown: json.providerCooldown,
  };
}

function SectionDescription({
  scope,
  trigger,
  effect,
}: {
  scope: string;
  trigger: string;
  effect: string;
}) {
  const t = useTranslations("settings");
  return (
    <details data-easy="row" className="px-4 text-sm text-text-muted">
      <summary className="flex min-h-11 cursor-pointer items-center text-[13px] font-medium text-text-main">
        {t("effectDetailsTitle")}
      </summary>
      <dl className="flex flex-col gap-2 pb-3 leading-relaxed">
        <div>
          <dt className="font-semibold text-text-main">{t("effectScopeHead")}</dt>
          <dd>{scope}</dd>
        </div>
        <div>
          <dt className="font-semibold text-text-main">{t("effectTriggerHead")}</dt>
          <dd>{trigger}</dd>
        </div>
        <div>
          <dt className="font-semibold text-text-main">{t("effectResultHead")}</dt>
          <dd>{effect}</dd>
        </div>
      </dl>
    </details>
  );
}

function ProfileColumn({
  title,
  term,
  icon,
  children,
}: {
  title: string;
  term?: string;
  icon: string;
  children: ReactNode;
}) {
  return (
    <div>
      <p
        data-easy="row"
        className="flex items-center gap-2 px-4 pb-1 pt-3 text-xs font-[650] text-text-muted"
      >
        <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
          {icon}
        </span>
        {title}
        {term ? <span className="font-normal opacity-70">({term})</span> : null}
      </p>
      <div className="[&>*+*]:border-t [&>*+*]:border-border">{children}</div>
    </div>
  );
}

function RequestQueueCard({
  value,
  onSave,
  saving,
}: {
  value: RequestQueueSettings;
  onSave: (next: RequestQueueSettings) => Promise<void>;
  saving: boolean;
}) {
  const t = useTranslations("settings");
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  return (
    <section>
      <GroupHead title={t("resilienceRequestQueueTitle")} />
      <Rows>
        <SectionIntro>{t("resilienceRequestQueueDesc")}</SectionIntro>
        <SectionDescription
          scope={t("resilienceRequestQueueScope")}
          trigger={t("resilienceRequestQueueTrigger")}
          effect={t("resilienceRequestQueueEffect")}
        />
        <BooleanField
          label={t("resilienceAutoEnableApiKeyProviders")}
          description={t("resilienceAutoEnableApiKeyProvidersDesc")}
          checked={draft.autoEnableApiKeyProviders}
          onChange={(autoEnableApiKeyProviders) =>
            setDraft((prev) => ({ ...prev, autoEnableApiKeyProviders }))
          }
        />
        <NumberField
          label={t("resilienceRequestsPerMinute")}
          value={draft.requestsPerMinute}
          min={1}
          onChange={(requestsPerMinute) => setDraft((prev) => ({ ...prev, requestsPerMinute }))}
        />
        <NumberField
          label={t("resilienceMinTimeBetweenRequests")}
          value={draft.minTimeBetweenRequestsMs}
          suffix="ms"
          onChange={(minTimeBetweenRequestsMs) =>
            setDraft((prev) => ({ ...prev, minTimeBetweenRequestsMs }))
          }
        />
        <NumberField
          label={t("resilienceConcurrentRequests")}
          value={draft.concurrentRequests}
          min={1}
          onChange={(concurrentRequests) => setDraft((prev) => ({ ...prev, concurrentRequests }))}
        />
        <NumberField
          label={t("resilienceMaxQueueWait")}
          value={draft.maxWaitMs}
          min={1}
          suffix="ms"
          onChange={(maxWaitMs) => setDraft((prev) => ({ ...prev, maxWaitMs }))}
        />
        <SaveRow
          dirty={isChanged(draft, value)}
          saving={saving}
          onCancel={() => setDraft(value)}
          onSave={() => onSave(draft)}
        />
      </Rows>
    </section>
  );
}

function ConnectionCooldownCard({
  value,
  onSave,
  saving,
}: {
  value: ResilienceResponse["connectionCooldown"];
  onSave: (next: ResilienceResponse["connectionCooldown"]) => Promise<void>;
  saving: boolean;
}) {
  const t = useTranslations("settings");
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  const renderProfile = (key: "oauth" | "apikey", title: string, term: string, icon: string) => {
    const current = draft[key];
    return (
      <ProfileColumn title={title} term={term} icon={icon}>
        <NumberField
          label={t("resilienceBaseCooldown")}
          value={current.baseCooldownMs}
          min={0}
          suffix="ms"
          onChange={(baseCooldownMs) =>
            setDraft((prev) => ({ ...prev, [key]: { ...prev[key], baseCooldownMs } }))
          }
        />
        <BooleanField
          label={t("resilienceUseUpstreamRetryHints")}
          description={t("resilienceUseUpstreamRetryHintsDesc")}
          checked={current.useUpstreamRetryHints}
          onChange={(useUpstreamRetryHints) =>
            setDraft((prev) => ({
              ...prev,
              [key]: { ...prev[key], useUpstreamRetryHints },
            }))
          }
        />
        <FieldBlock
          title={t("resilienceUseUpstream429BreakerHints")}
          sub={t("resilienceUseUpstream429BreakerHintsDesc")}
        >
          <select
            aria-label={t("resilienceUseUpstream429BreakerHints")}
            className="min-h-[var(--tap)] w-full rounded-control border border-border-strong bg-surface px-3 text-[16px] text-text-main sm:text-sm"
            value={
              current.useUpstream429BreakerHints === true
                ? "on"
                : current.useUpstream429BreakerHints === false
                  ? "off"
                  : "default"
            }
            onChange={(e) => {
              const v = e.target.value;
              const next: boolean | undefined = v === "on" ? true : v === "off" ? false : undefined;
              setDraft((prev) => {
                const profile = { ...prev[key] };
                if (next === undefined) {
                  delete (profile as { useUpstream429BreakerHints?: boolean })
                    .useUpstream429BreakerHints;
                } else {
                  (profile as { useUpstream429BreakerHints?: boolean }).useUpstream429BreakerHints =
                    next;
                }
                return { ...prev, [key]: profile };
              });
            }}
          >
            <option value="default">{t("resilienceDefaultPerProvider")}</option>
            <option value="on">{t("resilienceAlwaysOn")}</option>
            <option value="off">{t("resilienceAlwaysOff")}</option>
          </select>
        </FieldBlock>
        <NumberField
          label={t("resilienceMaxBackoffSteps")}
          value={current.maxBackoffSteps}
          min={0}
          onChange={(maxBackoffSteps) =>
            setDraft((prev) => ({ ...prev, [key]: { ...prev[key], maxBackoffSteps } }))
          }
        />
      </ProfileColumn>
    );
  };

  return (
    <section>
      <GroupHead title={t("resilienceConnectionCooldownTitle")} />
      <Rows>
        <SectionIntro>{t("resilienceConnectionCooldownDesc")}</SectionIntro>
        <SectionDescription
          scope={t("resilienceConnectionCooldownScope")}
          trigger={t("resilienceConnectionCooldownTrigger")}
          effect={t("resilienceConnectionCooldownEffect")}
        />
        <div className="[&>*+*]:border-t [&>*+*]:border-border">
          {renderProfile("oauth", t("oauthProviders"), t("oauthProvidersTerm"), "lock")}
          {renderProfile("apikey", t("apiKeyProviders"), t("apiKeyProvidersTerm"), "key")}
        </div>
        <SaveRow
          dirty={isChanged(draft, value)}
          saving={saving}
          onCancel={() => setDraft(value)}
          onSave={() => {
            // Build PATCH-ready payload: convert undefined useUpstream429BreakerHints
            // to explicit null sentinel so the server treats it as unset (not as
            // partial-merge "leave unchanged"). JSON.stringify drops undefined keys.
            const payload = {
              oauth: {
                ...draft.oauth,
                useUpstream429BreakerHints:
                  draft.oauth.useUpstream429BreakerHints === undefined
                    ? (null as unknown as boolean | undefined)
                    : draft.oauth.useUpstream429BreakerHints,
              },
              apikey: {
                ...draft.apikey,
                useUpstream429BreakerHints:
                  draft.apikey.useUpstream429BreakerHints === undefined
                    ? (null as unknown as boolean | undefined)
                    : draft.apikey.useUpstream429BreakerHints,
              },
            };
            return onSave(payload as typeof draft);
          }}
        />
      </Rows>
    </section>
  );
}

function ProviderBreakerCard({
  value,
  onSave,
  saving,
}: {
  value: ResilienceResponse["providerBreaker"];
  onSave: (next: ResilienceResponse["providerBreaker"]) => Promise<void>;
  saving: boolean;
}) {
  const t = useTranslations("settings");
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  const renderProfile = (key: "oauth" | "apikey", title: string, term: string, icon: string) => {
    const current = draft[key];
    return (
      <ProfileColumn title={title} term={term} icon={icon}>
        <NumberField
          label={t("resilienceFailureThreshold")}
          value={current.failureThreshold}
          min={1}
          onChange={(failureThreshold) =>
            setDraft((prev) => ({ ...prev, [key]: { ...prev[key], failureThreshold } }))
          }
        />
        <NumberField
          label={t("resilienceDegradationThreshold")}
          value={current.degradationThreshold}
          min={1}
          onChange={(degradationThreshold) =>
            setDraft((prev) => ({ ...prev, [key]: { ...prev[key], degradationThreshold } }))
          }
        />
        <NumberField
          label={t("resilienceResetTime")}
          value={current.resetTimeoutMs}
          min={1000}
          suffix="ms"
          onChange={(resetTimeoutMs) =>
            setDraft((prev) => ({ ...prev, [key]: { ...prev[key], resetTimeoutMs } }))
          }
        />
      </ProfileColumn>
    );
  };

  return (
    <section>
      <GroupHead title={t("resilienceProviderBreakerTitle")} />
      <Rows>
        <SectionIntro>{t("resilienceProviderBreakerDesc")}</SectionIntro>
        <SectionDescription
          scope={t("resilienceProviderBreakerScope")}
          trigger={t("resilienceProviderBreakerTrigger")}
          effect={t("resilienceProviderBreakerEffect")}
        />
        <div className="[&>*+*]:border-t [&>*+*]:border-border">
          {renderProfile("oauth", t("oauthProviders"), t("oauthProvidersTerm"), "lock")}
          {renderProfile("apikey", t("apiKeyProviders"), t("apiKeyProvidersTerm"), "key")}
        </div>
        <SaveRow
          dirty={isChanged(draft, value)}
          saving={saving}
          onCancel={() => setDraft(value)}
          onSave={() => onSave(draft)}
        />
      </Rows>
    </section>
  );
}

function WaitForCooldownCard({
  value,
  onSave,
  saving,
}: {
  value: WaitForCooldownSettings;
  onSave: (next: WaitForCooldownSettings) => Promise<void>;
  saving: boolean;
}) {
  const t = useTranslations("settings");
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  return (
    <section>
      <GroupHead title={t("resilienceWaitForCooldownTitle")} />
      <Rows>
        <SectionIntro>{t("resilienceWaitForCooldownDesc")}</SectionIntro>
        <SectionDescription
          scope={t("resilienceWaitForCooldownScope")}
          trigger={t("resilienceWaitForCooldownTrigger")}
          effect={t("resilienceWaitForCooldownEffect")}
        />
        <BooleanField
          label={t("resilienceEnableServerWait")}
          description={t("resilienceEnableServerWaitDesc")}
          checked={draft.enabled}
          onChange={(enabled) => setDraft((prev) => ({ ...prev, enabled }))}
        />
        <NumberField
          label={t("resilienceMaxAttempts")}
          value={draft.maxRetries}
          min={0}
          onChange={(maxRetries) => setDraft((prev) => ({ ...prev, maxRetries }))}
        />
        <NumberField
          label={t("resilienceMaxWaitPerAttempt")}
          value={draft.maxRetryWaitSec}
          min={0}
          suffix="sec"
          onChange={(maxRetryWaitSec) => setDraft((prev) => ({ ...prev, maxRetryWaitSec }))}
        />
        <SaveRow
          dirty={isChanged(draft, value)}
          saving={saving}
          onCancel={() => setDraft(value)}
          onSave={() => onSave(draft)}
        />
      </Rows>
    </section>
  );
}

function ComboCooldownWaitCard({
  value,
  onSave,
  saving,
}: {
  value: ComboCooldownWaitSettings;
  onSave: (next: ComboCooldownWaitSettings) => Promise<void>;
  saving: boolean;
}) {
  const t = useTranslations("settings");
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  const title = t("resilienceComboCooldownWaitTitle") || "Combo cooldown wait";
  const desc =
    t("resilienceComboCooldownWaitDesc") ||
    "For all combo strategies: wait out a short transient cooldown and re-dispatch instead of returning a 429 immediately. Never waits on quota_exhausted.";

  return (
    <section>
      <GroupHead title={title} />
      <Rows>
        <SectionIntro>{desc}</SectionIntro>
        <BooleanField
          label={t("resilienceEnableServerWait") || "Enabled"}
          description={
            t("resilienceComboCooldownWaitToggleDesc") ||
            "All combo strategies; never waits on quota_exhausted."
          }
          checked={draft.enabled}
          onChange={(enabled) => setDraft((prev) => ({ ...prev, enabled }))}
        />
        <NumberField
          label={t("resilienceComboCooldownMaxWaitMs") || "Max wait per attempt"}
          value={draft.maxWaitMs}
          min={0}
          suffix="ms"
          onChange={(maxWaitMs) => setDraft((prev) => ({ ...prev, maxWaitMs }))}
        />
        <NumberField
          label={t("resilienceMaxAttempts") || "Max attempts"}
          value={draft.maxAttempts}
          min={0}
          onChange={(maxAttempts) => setDraft((prev) => ({ ...prev, maxAttempts }))}
        />
        <NumberField
          label={t("resilienceComboCooldownBudgetMs") || "Total wait budget"}
          value={draft.budgetMs}
          min={0}
          suffix="ms"
          onChange={(budgetMs) => setDraft((prev) => ({ ...prev, budgetMs }))}
        />
        <SaveRow
          dirty={isChanged(draft, value)}
          saving={saving}
          onCancel={() => setDraft(value)}
          onSave={() => onSave(draft)}
        />
      </Rows>
    </section>
  );
}

function QuotaShareConcurrencyLimitCard({
  value,
  onSave,
  saving,
}: {
  value: QuotaShareConcurrencyLimitSettings;
  onSave: (next: QuotaShareConcurrencyLimitSettings) => Promise<void>;
  saving: boolean;
}) {
  const t = useTranslations("settings");
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  const title =
    t("resilienceQuotaShareConcurrencyTitle") || "Quota-share per-connection concurrency";
  const desc =
    t("resilienceQuotaShareConcurrencyDesc") ||
    "For quota-share combos only: when a connection sets a Max Concurrent cap, serialize concurrent requests to that subscription account so it is never flooded past its ceiling — excess requests wait in the queue instead of getting a 429. The cap comes from each connection's Max Concurrent field; this switch only enables/disables honoring it.";

  return (
    <section>
      <GroupHead title={title} />
      <Rows>
        <SectionIntro>{desc}</SectionIntro>
        <BooleanField
          label={t("resilienceEnableServerWait") || "Enabled"}
          description={
            t("resilienceQuotaShareConcurrencyToggleDesc") ||
            "Quota-share combos only; honors each connection's Max Concurrent cap."
          }
          checked={draft.enabled}
          onChange={(enabled) => setDraft((prev) => ({ ...prev, enabled }))}
        />
        <SaveRow
          dirty={isChanged(draft, value)}
          saving={saving}
          onCancel={() => setDraft(value)}
          onSave={() => onSave(draft)}
        />
      </Rows>
    </section>
  );
}

export function ProviderCooldownCard({
  value,
  onSave,
  saving,
}: {
  value: ProviderCooldownSettings;
  onSave: (next: ProviderCooldownSettings) => Promise<void>;
  saving: boolean;
}) {
  const t = useTranslations("settings");
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  return (
    <section>
      <GroupHead title={t("resilienceProviderCooldownTitle")} />
      <Rows>
        <SectionIntro>{t("resilienceProviderCooldownDesc")}</SectionIntro>
        <SectionDescription
          scope={t("resilienceProviderCooldownScope")}
          trigger={t("resilienceProviderCooldownTrigger")}
          effect={t("resilienceProviderCooldownEffect")}
        />
        <BooleanField
          label={t("resilienceProviderCooldownEnabled")}
          description={t("resilienceProviderCooldownEnabledDesc")}
          checked={draft.enabled}
          onChange={(enabled) => setDraft((prev) => ({ ...prev, enabled }))}
        />
        <NumberField
          label={t("resilienceProviderCooldownMin")}
          value={draft.minRetryCooldownMs}
          min={0}
          max={300000}
          suffix="ms"
          onChange={(minRetryCooldownMs) => setDraft((prev) => ({ ...prev, minRetryCooldownMs }))}
        />
        <NumberField
          label={t("resilienceProviderCooldownMax")}
          value={draft.maxRetryCooldownMs}
          min={0}
          max={3600000}
          suffix="ms"
          onChange={(maxRetryCooldownMs) => setDraft((prev) => ({ ...prev, maxRetryCooldownMs }))}
        />
        <SaveRow
          dirty={isChanged(draft, value)}
          saving={saving}
          onCancel={() => setDraft(value)}
          onSave={() => onSave(draft)}
        />
      </Rows>
    </section>
  );
}

export default function ResilienceTab() {
  const notify = useNotificationStore();
  const t = useTranslations("settings");
  const [data, setData] = useState<ResilienceResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [savingSection, setSavingSection] = useState<string | null>(null);
  const tx = useCallback(
    (key: string, fallback: string) => {
      if (typeof t.has === "function" && t.has(key as never)) {
        return t(key as never);
      }
      return fallback;
    },
    [t]
  );

  useEffect(() => {
    let mounted = true;

    const load = async () => {
      try {
        const response = await fetch("/api/resilience");
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        const json = await response.json();
        if (!mounted) return;
        setData(toResilienceResponse(json));
      } catch (error) {
        // Read from the store here: `notify` is a new object after every toast, and as a
        // dependency it loaded the settings again each time (a failed load without end).
        useNotificationStore
          .getState()
          .error(
            error instanceof Error
              ? error.message
              : tx("failedLoadResilience", "Failed to load resilience settings")
          );
      } finally {
        if (mounted) setLoading(false);
      }
    };

    void load();
    return () => {
      mounted = false;
    };
  }, [tx]);

  const savePatch = async (section: string, payload: Record<string, unknown>) => {
    setSavingSection(section);
    try {
      const response = await fetch("/api/resilience", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = await response.json();
      if (!response.ok) {
        throw new Error(json?.error?.message || json?.error || `HTTP ${response.status}`);
      }
      const next = toResilienceResponse(json);
      // Keep the object of every section that did not change, so unsaved edits in another
      // section are not thrown away by this save.
      setData((prev) => {
        if (!prev) return next;
        const merged = { ...next } as Record<string, unknown>;
        for (const key of Object.keys(next) as (keyof ResilienceResponse)[]) {
          if (JSON.stringify(prev[key]) === JSON.stringify(next[key])) merged[key] = prev[key];
        }
        return merged as ResilienceResponse;
      });
      notify.success(tx("savedSuccessfully", "Resilience settings updated."));
    } catch (error) {
      notify.error(
        error instanceof Error
          ? error.message
          : tx("saveFailed", "Failed to save resilience settings")
      );
      throw error;
    } finally {
      setSavingSection(null);
    }
  };

  if (loading && !data) {
    return (
      <Card className="p-4">
        <div className="flex items-center gap-2 text-sm text-text-muted">
          <span className="material-symbols-outlined animate-spin">progress_activity</span>
          {tx("loadingResilience", "Loading resilience settings...")}
        </div>
      </Card>
    );
  }

  if (!data) {
    return (
      <Card className="p-4">
        <p className="text-sm text-text-muted">
          {tx("failedLoadResilience", "Unable to load resilience settings.")}
        </p>
      </Card>
    );
  }

  return (
    <div className="flex flex-col">
      <AutoDisableCard />

      <RequestQueueCard
        value={data.requestQueue}
        saving={savingSection === "requestQueue"}
        onSave={(requestQueue) => savePatch("requestQueue", { requestQueue })}
      />
      <ConnectionCooldownCard
        value={data.connectionCooldown}
        saving={savingSection === "connectionCooldown"}
        onSave={(connectionCooldown) => savePatch("connectionCooldown", { connectionCooldown })}
      />
      <ProviderBreakerCard
        value={data.providerBreaker}
        saving={savingSection === "providerBreaker"}
        onSave={(providerBreaker) => savePatch("providerBreaker", { providerBreaker })}
      />
      <AdvancedSettingsGroup title={t("advanced")}>
        <WaitForCooldownCard
          value={data.waitForCooldown}
          saving={savingSection === "waitForCooldown"}
          onSave={(waitForCooldown) => savePatch("waitForCooldown", { waitForCooldown })}
        />
        <ComboCooldownWaitCard
          value={data.comboCooldownWait}
          saving={savingSection === "comboCooldownWait"}
          onSave={(comboCooldownWait) => savePatch("comboCooldownWait", { comboCooldownWait })}
        />
        <QuotaShareConcurrencyLimitCard
          value={data.quotaShareConcurrencyLimit}
          saving={savingSection === "quotaShareConcurrencyLimit"}
          onSave={(quotaShareConcurrencyLimit) =>
            savePatch("quotaShareConcurrencyLimit", { quotaShareConcurrencyLimit })
          }
        />
        <ProviderCooldownCard
          value={data.providerCooldown}
          saving={savingSection === "providerCooldown"}
          onSave={(providerCooldown) => savePatch("providerCooldown", { providerCooldown })}
        />
        <ModelLockoutCard />
      </AdvancedSettingsGroup>
    </div>
  );
}
