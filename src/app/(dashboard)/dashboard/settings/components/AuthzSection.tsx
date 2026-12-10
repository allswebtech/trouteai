"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Button, Input, Modal } from "@/shared/components";
import { Rows, GroupHead, SwitchRow, FieldBlock, StatePill } from "@/shared/components/easy";
import type { PillKind } from "@/shared/constants/stateWords";
import {
  isRefusedBypassPrefix,
  savableBypassPrefixes,
} from "@/shared/constants/spawnCapablePrefixes";
import { useTranslations } from "next-intl";

type TierName = "LOCAL_ONLY" | "ALWAYS_PROTECTED" | "MANAGEMENT" | "CLIENT_API" | "PUBLIC";

interface TierEntry {
  name: TierName;
  prefixes: string[];
  description: string;
  bypassable: boolean;
}

interface CorsStatus {
  allowAll: boolean;
  allowedOrigins: string[];
}

interface InventoryPayload {
  tiers: TierEntry[];
  bypassEnabled: boolean;
  bypassPrefixes: string[];
  spawnCapablePrefixes: string[];
  cors?: CorsStatus;
}

interface StatusMessage {
  type: "success" | "error";
  message: string;
}

type ErrorCode =
  | "PASSWORD_REQUIRED"
  | "PASSWORD_MISMATCH"
  | "INSUFFICIENT_SCOPE"
  | "BYPASS_PREFIX_NOT_ALLOWED"
  | "GENERIC";

const PILL_OF: Record<string, PillKind> = {
  error: "err",
  warning: "warn",
  info: "acc",
  default: "off",
  success: "ok",
};

// ─── helpers ──────────────────────────────────────────────────────────────

function tierBadgeVariant(
  tier: TierName,
  prefix: string,
  spawnCapable: ReadonlyArray<string>,
  bypassPrefixes: ReadonlyArray<string>,
  bypassEnabled: boolean
): { variant: "default" | "success" | "warning" | "error" | "info"; key: string } {
  if (spawnCapable.some((p) => prefix === p || prefix.startsWith(p))) {
    return { variant: "error", key: "spawn_capable" };
  }
  if (tier === "LOCAL_ONLY") {
    const isLive = bypassEnabled && bypassPrefixes.some((p) => p === prefix);
    return isLive ? { variant: "warning", key: "bypassable" } : { variant: "info", key: "strict" };
  }
  if (tier === "ALWAYS_PROTECTED") return { variant: "error", key: "always_protected" };
  if (tier === "PUBLIC") return { variant: "default", key: "public" };
  return { variant: "info", key: "auth_required" };
}

function parseErrorCode(payload: unknown): ErrorCode {
  if (!payload || typeof payload !== "object") return "GENERIC";
  const errorField = (payload as { error?: unknown }).error;
  if (typeof errorField === "string") {
    if (errorField.toLowerCase().includes("manage")) return "INSUFFICIENT_SCOPE";
    return "GENERIC";
  }
  if (errorField && typeof errorField === "object") {
    const code = (errorField as { code?: unknown }).code;
    if (
      code === "PASSWORD_REQUIRED" ||
      code === "PASSWORD_MISMATCH" ||
      code === "INSUFFICIENT_SCOPE" ||
      code === "BYPASS_PREFIX_NOT_ALLOWED"
    ) {
      return code;
    }
    // Zod validation surface (T-011 emits BYPASS_PREFIX_NOT_ALLOWED inside
    // `error.details[].message`).
    const details = (errorField as { details?: unknown }).details;
    if (Array.isArray(details)) {
      for (const d of details) {
        const m = (d as { message?: unknown }).message;
        if (typeof m === "string" && m.includes("BYPASS_PREFIX_NOT_ALLOWED")) {
          return "BYPASS_PREFIX_NOT_ALLOWED";
        }
      }
    }
  }
  return "GENERIC";
}

// ─── component ────────────────────────────────────────────────────────────

export default function AuthzSection() {
  const t = useTranslations("settings");
  const [inventory, setInventory] = useState<InventoryPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Draft state — only persisted on Save (security-impacting fields require
  // a password re-prompt before the PATCH is fired).
  const [draftEnabled, setDraftEnabled] = useState<boolean>(true);
  const [draftPrefixes, setDraftPrefixes] = useState<string[]>([]);
  const [newPrefixInput, setNewPrefixInput] = useState("");

  const [passwordModalOpen, setPasswordModalOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [status, setStatus] = useState<StatusMessage | null>(null);

  const loadInventory = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetch("/api/settings/authz-inventory", {
        credentials: "include",
      });
      if (!res.ok) {
        const code = parseErrorCode(await res.json().catch(() => null));
        setLoadError(t(`authz.error.${code}`));
        return;
      }
      const data = (await res.json()) as InventoryPayload;
      setInventory(data);
      setDraftEnabled(data.bypassEnabled);
      setDraftPrefixes([...data.bypassPrefixes]);
    } catch {
      setLoadError(t("authz.loadError"));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void loadInventory();
  }, [loadInventory]);

  const dirty = useMemo(() => {
    if (!inventory) return false;
    if (draftEnabled !== inventory.bypassEnabled) return true;
    if (draftPrefixes.length !== inventory.bypassPrefixes.length) return true;
    const a = [...draftPrefixes].sort();
    const b = [...inventory.bypassPrefixes].sort();
    return a.some((p, i) => p !== b[i]);
  }, [draftEnabled, draftPrefixes, inventory]);

  const spawnCapable = useMemo(() => inventory?.spawnCapablePrefixes ?? [], [inventory]);

  const handleAddPrefix = () => {
    const trimmed = newPrefixInput.trim();
    if (!trimmed) return;
    // The same rule as the save (same, under, or parent of a spawn-capable path): a refused
    // prefix never enters the draft, since it could not be saved.
    if (isRefusedBypassPrefix(trimmed)) {
      setStatus({ type: "error", message: t("authz.error.BYPASS_PREFIX_NOT_ALLOWED") });
      return;
    }
    if (draftPrefixes.includes(trimmed)) {
      setNewPrefixInput("");
      return;
    }
    setDraftPrefixes((prev) => [...prev, trimmed]);
    setNewPrefixInput("");
  };

  // Every saved row can be removed, a refused one too (it is ignored at runtime and dropped on
  // the next save).
  const handleRemovePrefix = (prefix: string) => {
    setDraftPrefixes((prev) => prev.filter((p) => p !== prefix));
  };

  const handleSaveRequest = () => {
    if (!dirty) return;
    setCurrentPassword("");
    setStatus(null);
    setPasswordModalOpen(true);
  };

  const handleSubmit = async () => {
    if (!currentPassword) {
      setStatus({ type: "error", message: t("authz.error.PASSWORD_REQUIRED") });
      return;
    }
    setSubmitting(true);
    setStatus(null);
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          localOnlyManageScopeBypassEnabled: draftEnabled,
          // A row saved before its path was refused is left out, so the save is accepted.
          localOnlyManageScopeBypassPrefixes: savableBypassPrefixes(draftPrefixes),
          currentPassword,
        }),
      });
      if (!res.ok) {
        const payload = await res.json().catch(() => null);
        const code = parseErrorCode(payload);
        setStatus({ type: "error", message: t(`authz.error.${code}`) });
        return;
      }
      setStatus({ type: "success", message: t("authz.saved") });
      setPasswordModalOpen(false);
      setCurrentPassword("");
      await loadInventory();
    } catch {
      setStatus({ type: "error", message: t("authz.error.GENERIC") });
    } finally {
      setSubmitting(false);
    }
  };

  // ─── render ─────────────────────────────────────────────────────────────

  if (loading || loadError || !inventory) {
    return (
      <section>
        <GroupHead title={t("authz.title")} />
        <Rows>
          <p
            data-easy="row"
            className={`px-4 py-3 text-[12.5px] ${loadError || !loading ? "text-error" : "text-text-muted"}`}
          >
            {loading ? t("authz.loading") : (loadError ?? t("authz.loadError"))}
          </p>
        </Rows>
      </section>
    );
  }

  const pill = (variant: string, label: string) => (
    <StatePill kind={PILL_OF[variant] ?? "off"}>{label}</StatePill>
  );

  return (
    <>
      {inventory.cors?.allowAll && (
        <div
          data-testid="cors-wildcard-banner"
          role="alert"
          className="mt-[22px] flex items-start gap-3 rounded-card bg-warning-soft px-4 py-3 text-warning-text"
        >
          <span className="material-symbols-outlined mt-0.5 text-[20px]" aria-hidden="true">
            warning
          </span>
          <div className="flex flex-col gap-1">
            <p className="text-[13.5px] font-semibold">{t("authz.cors.wildcard.title")}</p>
            <p className="text-[12.5px]">{t("authz.cors.wildcard.desc")}</p>
          </div>
        </div>
      )}

      <section>
        <GroupHead title={t("authz.bypass.section")} />
        <Rows>
          <SwitchRow
            title={t("authz.bypass.kill_switch.label")}
            sub={t("authz.bypass.kill_switch.desc")}
            checked={draftEnabled}
            onChange={setDraftEnabled}
            disabled={submitting}
          />
          <div data-easy="row" className="px-4 py-3">
            <p className="text-[13.5px] font-[550] text-text-main">
              {t("authz.bypass.prefix.label")}
            </p>
            <p className="mt-0.5 text-[12.5px] leading-snug text-text-muted">
              {t("authz.bypass.prefix.desc")}
            </p>
            {draftPrefixes.length === 0 && (
              <p className="mt-2 text-[12.5px] italic text-text-muted">
                {t("authz.bypass.prefix.empty")}
              </p>
            )}
          </div>
          {draftPrefixes.map((prefix) => {
            const refused = isRefusedBypassPrefix(prefix);
            return (
              <div
                key={prefix}
                data-easy="row"
                className="flex min-h-12 items-center gap-2 py-1.5 ps-4 pe-2"
              >
                <span className="min-w-0 flex-1">
                  <code className="block break-all font-mono text-[13px]">{prefix}</code>
                  {refused && (
                    <span className="block text-[12px] text-error">
                      {t("authz.bypass.refused_saved_note")}
                    </span>
                  )}
                </span>
                <Button
                  variant="ghost"
                  onClick={() => handleRemovePrefix(prefix)}
                  disabled={submitting}
                >
                  {t("remove")}
                </Button>
              </div>
            );
          })}
          {spawnCapable
            .filter((p) => !draftPrefixes.includes(p))
            .map((prefix) => (
              <div
                key={`locked:${prefix}`}
                data-easy="row"
                className="flex min-h-12 items-center gap-2 py-1.5 ps-4 pe-4"
              >
                <span className="min-w-0 flex-1">
                  <code className="block break-all font-mono text-[13px]">{prefix}</code>
                  <span className="block text-[12px] text-error">
                    {t("authz.bypass.cli_tools_runtime_note")}
                  </span>
                </span>
                {pill("error", t("authz.badge.spawn_capable"))}
              </div>
            ))}
          <FieldBlock title={t("authz.bypass.prefix.add")}>
            <Input
              type="text"
              placeholder={t("authz.bypass.prefix.placeholder")}
              value={newPrefixInput}
              onChange={(e) => setNewPrefixInput(e.target.value)}
              disabled={submitting}
            />
            <Button
              variant="secondary"
              className="mt-2.5"
              onClick={handleAddPrefix}
              disabled={!newPrefixInput.trim() || submitting}
            >
              {t("authz.bypass.prefix.add")}
            </Button>
          </FieldBlock>
          <div
            data-easy="row"
            className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
          >
            <div className="min-w-0 text-[12.5px]">
              {dirty && <span className="text-warning">{t("authz.pending")}</span>}
              {status && (
                <span
                  className={`${dirty ? "ms-3" : ""} ${status.type === "error" ? "text-error" : "text-success"}`}
                >
                  {status.message}
                </span>
              )}
            </div>
            <Button variant="primary" onClick={handleSaveRequest} disabled={!dirty || submitting}>
              {t("authz.save")}
            </Button>
          </div>
        </Rows>
      </section>

      <section>
        <GroupHead title={t("authz.title")} />
        <p className="mx-0.5 mb-2.5 text-[12.5px] leading-snug text-text-muted">
          {t("authz.description")}
        </p>
        <div className="flex flex-col gap-3.5">
          {inventory.tiers.map((tier) => (
            <Rows key={tier.name}>
              <div data-easy="row" className="px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-[13.5px] font-[650] text-text-main">
                    {t(`authz.tier.${tier.name}`)}
                  </h3>
                  {tier.bypassable && pill("warning", t("authz.badge.bypassable"))}
                </div>
                <p className="mt-0.5 text-[12.5px] leading-snug text-text-muted">
                  {tier.description}
                </p>
              </div>
              {tier.prefixes.map((prefix) => {
                const badge = tierBadgeVariant(
                  tier.name,
                  prefix,
                  inventory.spawnCapablePrefixes,
                  inventory.bypassPrefixes,
                  inventory.bypassEnabled
                );
                return (
                  <div
                    key={`${tier.name}:${prefix}`}
                    data-easy="row"
                    className="flex min-h-12 items-center justify-between gap-3 px-4 py-2"
                  >
                    <code className="min-w-0 break-all font-mono text-[13px]">{prefix}</code>
                    {pill(badge.variant, t(`authz.badge.${badge.key}`))}
                  </div>
                );
              })}
            </Rows>
          ))}
        </div>
      </section>

      {/* Password re-auth modal — fires for every security-impacting PATCH */}
      <Modal
        isOpen={passwordModalOpen}
        onClose={() => {
          if (!submitting) {
            setPasswordModalOpen(false);
            setCurrentPassword("");
          }
        }}
        title={t("authz.password.prompt.label")}
        footer={
          <div className="flex justify-end gap-2">
            <Button
              variant="ghost"
              onClick={() => {
                setPasswordModalOpen(false);
                setCurrentPassword("");
              }}
              disabled={submitting}
            >
              {t("authz.password.cancel")}
            </Button>
            <Button
              variant="primary"
              onClick={handleSubmit}
              loading={submitting}
              disabled={!currentPassword || submitting}
            >
              {t("authz.password.submit")}
            </Button>
          </div>
        }
      >
        <div className="flex flex-col gap-3">
          <p className="text-sm text-text-muted">{t("authz.password.prompt.desc")}</p>
          <Input
            type="password"
            placeholder={t("authz.password.placeholder")}
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
            autoFocus
          />
          {status?.type === "error" && <p className="text-sm text-error">{status.message}</p>}
        </div>
      </Modal>
    </>
  );
}
