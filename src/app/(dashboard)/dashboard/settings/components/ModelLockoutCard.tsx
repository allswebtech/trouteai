"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/shared/components";
import { Rows, GroupHead, SwitchRow, FieldBlock } from "@/shared/components/easy";
import { useNotificationStore } from "@/store/notificationStore";
import { useTranslations } from "next-intl";

type ModelLockoutSettings = {
  enabled: boolean;
  errorCodes: number[];
  baseCooldownMs: number;
  maxCooldownMs: number;
  maxBackoffSteps: number;
  useExponentialBackoff: boolean;
};

const DEFAULTS: ModelLockoutSettings = {
  enabled: false,
  errorCodes: [403, 404, 429, 502, 503, 504],
  baseCooldownMs: 120_000,
  maxCooldownMs: 1_800_000,
  maxBackoffSteps: 10,
  useExponentialBackoff: true,
};

function NumberField({
  label,
  sub,
  value,
  suffix,
  min = 0,
  max,
  hint,
  onChange,
}: {
  label: string;
  sub?: string;
  value: number;
  suffix?: string;
  min?: number;
  max?: number;
  hint?: string;
  onChange: (value: number) => void;
}) {
  return (
    <FieldBlock title={label} sub={sub}>
      <div className="flex items-center gap-2">
        <input
          type="number"
          aria-label={label}
          min={min}
          max={max}
          value={value}
          onChange={(event) => {
            if (event.target.value === "") return;
            const nextValue = Number(event.target.value);
            if (Number.isFinite(nextValue)) {
              onChange(nextValue);
            }
          }}
          className="min-h-[var(--tap)] w-full rounded-control border border-border-strong bg-surface px-3 text-[16px] text-text-main focus:border-primary focus:outline-none sm:text-sm"
        />
        {suffix ? <span className="text-xs text-text-muted">{suffix}</span> : null}
      </div>
      {hint ? <p className="mt-1.5 text-xs text-text-muted">{hint}</p> : null}
    </FieldBlock>
  );
}

export default function ModelLockoutCard() {
  const t = useTranslations("settings");
  const tc = useTranslations("common");
  const notify = useNotificationStore();

  const [data, setData] = useState<ModelLockoutSettings>(DEFAULTS);
  const [draft, setDraft] = useState<ModelLockoutSettings>(DEFAULTS);
  const [errorCodesInput, setErrorCodesInput] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let mounted = true;

    const load = async () => {
      try {
        const res = await fetch("/api/settings", { cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        if (!mounted) return;

        const raw = (json as Record<string, unknown>).modelLockout as
          Record<string, unknown> | undefined;

        const parsed: ModelLockoutSettings = {
          enabled: typeof raw?.enabled === "boolean" ? raw.enabled : DEFAULTS.enabled,
          errorCodes: Array.isArray(raw?.errorCodes)
            ? [...(raw.errorCodes as number[])].sort((a, b) => a - b)
            : [...DEFAULTS.errorCodes].sort((a, b) => a - b),
          baseCooldownMs:
            typeof raw?.baseCooldownMs === "number" ? raw.baseCooldownMs : DEFAULTS.baseCooldownMs,
          maxCooldownMs:
            typeof raw?.maxCooldownMs === "number" ? raw.maxCooldownMs : DEFAULTS.maxCooldownMs,
          maxBackoffSteps:
            typeof raw?.maxBackoffSteps === "number"
              ? raw.maxBackoffSteps
              : DEFAULTS.maxBackoffSteps,
          useExponentialBackoff:
            typeof raw?.useExponentialBackoff === "boolean"
              ? raw.useExponentialBackoff
              : DEFAULTS.useExponentialBackoff,
        };

        setData(parsed);
        setDraft(parsed);
        setErrorCodesInput("");
      } catch (error) {
        // Read from the store here: `notify` is a new object after every toast, and as a
        // dependency it loaded the settings again each time and threw away the draft.
        useNotificationStore
          .getState()
          .error(error instanceof Error ? error.message : t("modelLockoutLoadFailed"));
      } finally {
        if (mounted) setLoading(false);
      }
    };

    void load();
    return () => {
      mounted = false;
    };
  }, [t]);

  const hasChanges =
    draft.enabled !== data.enabled ||
    JSON.stringify([...draft.errorCodes].sort((a, b) => a - b)) !==
      JSON.stringify([...data.errorCodes].sort((a, b) => a - b)) ||
    draft.baseCooldownMs !== data.baseCooldownMs ||
    draft.maxCooldownMs !== data.maxCooldownMs ||
    draft.useExponentialBackoff !== data.useExponentialBackoff ||
    draft.maxBackoffSteps !== data.maxBackoffSteps;

  function validateDraft(d: ModelLockoutSettings): string | null {
    if (d.baseCooldownMs < 5000 || d.baseCooldownMs > 600000)
      return t("modelLockoutBaseRangeError");
    if (d.maxCooldownMs < 5000 || d.maxCooldownMs > 3600000) return t("modelLockoutMaxRangeError");
    if (d.maxCooldownMs < d.baseCooldownMs) return t("modelLockoutOrderError");
    if (d.maxBackoffSteps < 0 || d.maxBackoffSteps > 20) return t("modelLockoutStepsRangeError");
    return null;
  }

  const handleSave = async () => {
    const validationError = validateDraft(draft);
    if (validationError) {
      notify.error(validationError);
      return;
    }
    setSaving(true);
    const saveDraft = { ...draft, errorCodes: draft.errorCodes };
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modelLockout: saveDraft }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        const issues = err?.error?.issues ?? err?.error?.details;
        if (Array.isArray(issues) && issues.length > 0) {
          const fieldLabels: Record<string, string> = {
            "modelLockout.baseCooldownMs": t("modelLockoutBaseCooldown"),
            "modelLockout.maxCooldownMs": t("modelLockoutMaxCooldown"),
            "modelLockout.maxBackoffSteps": t("modelLockoutMaxBackoffSteps"),
            "modelLockout.errorCodes": t("modelLockoutErrorCodes"),
          };
          // The route names the field in `field` ("modelLockout.baseCooldownMs"); a Zod issue
          // names it as a `path` list.
          const msg = issues
            .map((d: { field?: string; path?: (string | number)[]; message?: string }) => {
              const field = d.field ?? d.path?.join(".") ?? "";
              return `${fieldLabels[field] || field}: ${d.message}`;
            })
            .filter(Boolean)
            .join("\n");
          if (msg) throw new Error(msg);
        }
        throw new Error(err?.error?.message || `HTTP ${res.status}`);
      }
      const json = await res.json();
      const raw = (json as Record<string, unknown>).modelLockout as
        Record<string, unknown> | undefined;
      if (raw) {
        setData({
          enabled: typeof raw.enabled === "boolean" ? raw.enabled : saveDraft.enabled,
          errorCodes: Array.isArray(raw.errorCodes)
            ? [...(raw.errorCodes as number[])].sort((a, b) => a - b)
            : [...saveDraft.errorCodes].sort((a, b) => a - b),
          baseCooldownMs:
            typeof raw.baseCooldownMs === "number" ? raw.baseCooldownMs : saveDraft.baseCooldownMs,
          maxCooldownMs:
            typeof raw.maxCooldownMs === "number" ? raw.maxCooldownMs : saveDraft.maxCooldownMs,
          maxBackoffSteps:
            typeof raw.maxBackoffSteps === "number"
              ? raw.maxBackoffSteps
              : saveDraft.maxBackoffSteps,
          useExponentialBackoff:
            typeof raw.useExponentialBackoff === "boolean"
              ? raw.useExponentialBackoff
              : saveDraft.useExponentialBackoff,
        });
      } else {
        setData(saveDraft);
      }
      setErrorCodesInput("");
      notify.success(t("savedSuccessfully"));
    } catch (error) {
      notify.error(error instanceof Error ? error.message : t("modelLockoutSaveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handleReset = () => {
    setDraft(data);
    setErrorCodesInput("");
  };

  const commitErrorCodes = (inputOverride?: string) => {
    const raw = inputOverride ?? errorCodesInput;
    const code = Number(raw);
    if (!Number.isFinite(code) || code < 100 || code > 599) return;
    if (draft.errorCodes.includes(code)) {
      setErrorCodesInput("");
      return;
    }
    setDraft((prev) => ({
      ...prev,
      errorCodes: [...prev.errorCodes, code].sort((a, b) => a - b),
    }));
    setErrorCodesInput("");
  };

  const removeErrorCode = (code: number) => {
    setDraft((prev) => ({
      ...prev,
      errorCodes: prev.errorCodes.filter((c) => c !== code),
    }));
  };

  const handleResetDefaults = () => {
    setDraft({
      ...DEFAULTS,
      errorCodes: [...DEFAULTS.errorCodes].sort((a, b) => a - b),
    });
    setErrorCodesInput("");
  };

  const notifyRef = useRef<HTMLAudioElement | null>(null);
  const playNotify = useCallback(() => {
    try {
      if (notifyRef.current) {
        notifyRef.current.pause();
        notifyRef.current.currentTime = 0;
      } else {
        notifyRef.current = new Audio("/audio/ui-notify.mp3");
        notifyRef.current.volume = 0.3;
      }
      void notifyRef.current.play();
    } catch {
      // Audio is optional.
    }
  }, []);

  if (loading) {
    return (
      <section>
        <GroupHead title={t("modelLockout")} />
        <Rows>
          <div
            data-easy="row"
            className="flex items-center gap-2 px-4 py-3 text-sm text-text-muted"
          >
            <span className="material-symbols-outlined animate-spin">progress_activity</span>
            {t("modelLockoutLoading")}
          </div>
        </Rows>
      </section>
    );
  }

  return (
    <section>
      <GroupHead title={t("modelLockout")} />
      <Rows>
        <p data-easy="row" className="px-4 py-3 text-[12.5px] leading-snug text-text-muted">
          {t("modelLockoutPageDescription")}
        </p>

        <SwitchRow
          title={t("modelLockoutEnabled")}
          sub={t("modelLockoutEnabledDescription")}
          checked={draft.enabled}
          onChange={(checked) => {
            setDraft((prev) => ({ ...prev, enabled: checked }));
            playNotify();
          }}
        />

        <FieldBlock
          title={t("modelLockoutErrorCodes")}
          sub={t("modelLockoutErrorCodesDescription")}
        >
          {draft.errorCodes.length > 0 && (
            <div className="mb-3 flex flex-wrap items-center gap-1.5">
              {draft.errorCodes.map((code) => (
                <span
                  key={code}
                  className="inline-flex items-center gap-1 rounded-full bg-primary-soft py-0.5 ps-3 text-sm font-medium text-primary-text"
                >
                  {code}
                  <button
                    type="button"
                    onClick={() => removeErrorCode(code)}
                    className="inline-flex size-11 items-center justify-center rounded-full transition-colors hover:bg-surface-2"
                    aria-label={t("removeErrorCode", { code })}
                  >
                    <span className="material-symbols-outlined text-[18px] leading-none">
                      close
                    </span>
                  </button>
                </span>
              ))}
            </div>
          )}

          <div className="flex items-center gap-2">
            <input
              type="text"
              inputMode="numeric"
              aria-label={t("addErrorCode")}
              value={errorCodesInput}
              onChange={(e) => {
                const raw = e.target.value.replace(/[^0-9]/g, "");
                if (raw.length <= 3) setErrorCodesInput(raw);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitErrorCodes();
                }
              }}
              placeholder={t("addErrorCode")}
              className="min-h-[var(--tap)] min-w-0 flex-1 rounded-control border border-border-strong bg-surface px-3 text-[16px] text-text-main outline-none transition-colors placeholder:text-text-muted focus:border-primary sm:text-sm"
            />
            <button
              type="button"
              onClick={() => commitErrorCodes()}
              disabled={!errorCodesInput.trim()}
              className="min-h-[var(--tap)] shrink-0 rounded-control border border-border-strong bg-surface px-4 text-sm font-semibold text-text-main transition-colors hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {tc("add")}
            </button>
          </div>

          {draft.errorCodes.length === 0 && errorCodesInput === "" && (
            <div className="mt-3 flex flex-wrap items-center gap-1.5">
              <span className="me-1 text-xs text-text-muted">{t("suggestions")}</span>
              {[403, 404, 429, 502, 503, 504].map((code) => (
                <button
                  key={code}
                  type="button"
                  onClick={() => commitErrorCodes(String(code))}
                  className="inline-flex min-h-11 items-center rounded-full border border-border-strong bg-surface px-3 text-xs text-text-muted transition-colors hover:text-primary-text"
                >
                  +{code}
                </button>
              ))}
            </div>
          )}
        </FieldBlock>

        <NumberField
          label={t("modelLockoutBaseCooldown")}
          sub={t("modelLockoutBaseCooldownDescription")}
          value={draft.baseCooldownMs}
          min={5000}
          max={600000}
          suffix="ms"
          hint="5,000ms — 600,000ms"
          onChange={(baseCooldownMs) => setDraft((prev) => ({ ...prev, baseCooldownMs }))}
        />

        <NumberField
          label={t("modelLockoutMaxCooldown")}
          sub={t("modelLockoutMaxCooldownDescription")}
          value={draft.maxCooldownMs}
          min={draft.baseCooldownMs}
          max={3600000}
          suffix="ms"
          hint={t("modelLockoutMaxCooldownHint")}
          onChange={(maxCooldownMs) => setDraft((prev) => ({ ...prev, maxCooldownMs }))}
        />

        <SwitchRow
          title={t("modelLockoutExponentialBackoff")}
          sub={t("modelLockoutExponentialBackoffDescription")}
          checked={draft.useExponentialBackoff}
          onChange={(checked) => {
            setDraft((prev) => ({
              ...prev,
              useExponentialBackoff: checked,
            }));
            playNotify();
          }}
        />

        <NumberField
          label={t("modelLockoutMaxBackoffSteps")}
          sub={t("modelLockoutMaxBackoffStepsDescription")}
          value={draft.maxBackoffSteps}
          min={0}
          onChange={(maxBackoffSteps) => setDraft((prev) => ({ ...prev, maxBackoffSteps }))}
        />

        <div data-easy="row" className="flex flex-wrap items-center justify-end gap-2 px-4 py-3">
          <Button variant="secondary" onClick={handleResetDefaults} disabled={saving}>
            {t("resetDefaults")}
          </Button>
          {hasChanges && (
            <Button variant="secondary" onClick={handleReset} disabled={saving}>
              {tc("cancel")}
            </Button>
          )}
          <Button
            variant="primary"
            icon="save"
            onClick={handleSave}
            disabled={!hasChanges || saving}
          >
            {saving ? tc("saving") : tc("save")}
          </Button>
        </div>
      </Rows>
    </section>
  );
}
