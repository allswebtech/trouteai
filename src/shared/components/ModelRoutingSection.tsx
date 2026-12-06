"use client";

import { confirmDialog } from "./ConfirmDialog";
import { useState, useEffect } from "react";
import { useTranslations } from "next-intl";
import Button from "./Button";
import Input from "./Input";
import Select from "./Select";
import Toggle from "./Toggle";
import { Rows, GroupHead, FieldBlock } from "./easy";
import { matchesOnlyPaidModels } from "@/shared/utils/freeModels";
import { useNotificationStore } from "@/store/notificationStore";

/** The reason in a refused write's answer body, or null when it carries no readable words. */
export function refusalReason(body: unknown): string | null {
  const error = (body as { error?: unknown } | null)?.error;
  if (typeof error === "string" && error.trim()) return error.trim();
  const message = (error as { message?: unknown } | null)?.message;
  if (typeof message === "string" && message.trim()) return message.trim();
  return null;
}

export interface ModelMapping {
  id: string;
  pattern: string;
  comboId: string;
  comboName?: string;
  priority: number;
  enabled: boolean;
  description: string;
}

interface Combo {
  id: string;
  name: string;
}

export default function ModelRoutingSection({ combos: externalCombos }: { combos?: Combo[] } = {}) {
  const t = useTranslations("settings");
  const tc = useTranslations("common");
  const notify = useNotificationStore();
  const [mappings, setMappings] = useState<ModelMapping[]>([]);
  const [internalCombos, setInternalCombos] = useState<Combo[]>([]);
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [hidePaidModels, setHidePaidModels] = useState(false);
  const [saving, setSaving] = useState(false);
  const combos = externalCombos || internalCombos;

  // Form state
  const [pattern, setPattern] = useState("");
  const [comboId, setComboId] = useState("");
  const [priority, setPriority] = useState(0);
  const [description, setDescription] = useState("");

  const loadMappings = async () => {
    try {
      const res = await fetch("/api/model-combo-mappings");
      if (res.ok) {
        const data = await res.json();
        return data.mappings || [];
      }
    } catch {}
    return [];
  };

  useEffect(() => {
    let cancelled = false;
    loadMappings().then((data) => {
      if (!cancelled) {
        setMappings(data);
        setLoading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Read hidePaidModels once so the pattern field can warn (fail-open)
  // when it resolves only to paid model families.
  useEffect(() => {
    let cancelled = false;
    fetch("/api/settings")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!cancelled && data) setHidePaidModels(data.hidePaidModels === true);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (externalCombos !== undefined) return;
    let cancelled = false;
    fetch("/api/combos")
      .then((res) => (res.ok ? res.json() : { combos: [] }))
      .then((data) => {
        if (!cancelled) {
          setInternalCombos(Array.isArray(data?.combos) ? data.combos : []);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [externalCombos]);

  const refetchMappings = async () => {
    const data = await loadMappings();
    setMappings(data);
  };

  const resetForm = () => {
    setPattern("");
    setComboId("");
    setPriority(0);
    setDescription("");
    setAdding(false);
    setEditingId(null);
  };

  const handleSave = async () => {
    if (saving || !pattern.trim() || !comboId) return;

    // A second press while the first save runs would store the rule twice.
    setSaving(true);
    try {
      if (editingId) {
        const res = await fetch(`/api/model-combo-mappings/${editingId}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pattern: pattern.trim(), comboId, priority, description }),
        });
        if (res.ok) await refetchMappings();
      } else {
        const res = await fetch("/api/model-combo-mappings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pattern: pattern.trim(), comboId, priority, description }),
        });
        if (res.ok) await refetchMappings();
      }
    } catch {}
    setSaving(false);
    resetForm();
  };

  const handleEdit = (m: ModelMapping) => {
    setPattern(m.pattern);
    setComboId(m.comboId);
    setPriority(m.priority);
    setDescription(m.description);
    setEditingId(m.id);
    setAdding(true);
  };

  const handleDelete = async (id: string) => {
    if (!(await confirmDialog({ message: t("deleteRoutingRule") }))) return;
    try {
      const res = await fetch(`/api/model-combo-mappings/${id}`, { method: "DELETE" });
      // Only a rule the server no longer has leaves the list (404: already gone).
      if (res.ok || res.status === 404) {
        setMappings((prev) => prev.filter((m) => m.id !== id));
        return;
      }
      // A refused delete keeps the row and says why, as the other failed writes on this page do.
      const body = await res.json().catch(() => null);
      notify.error(
        t("deleteRoutingRuleFailed"),
        refusalReason(body) ?? t("deleteRoutingRuleNoReason")
      );
    } catch (err) {
      notify.error(t("deleteRoutingRuleFailed"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggle = async (m: ModelMapping) => {
    try {
      const res = await fetch(`/api/model-combo-mappings/${m.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: !m.enabled }),
      });
      if (res.ok) {
        setMappings((prev) => prev.map((x) => (x.id === m.id ? { ...x, enabled: !x.enabled } : x)));
      }
    } catch {}
  };

  // Fail-open heuristic — only warn/block when the pattern resolves
  // to at least one model AND every match is paid. A pattern matching a
  // mix of free and paid models (or nothing recognizable) is left alone.
  const patternIsPaidOnly = hidePaidModels && matchesOnlyPaidModels(pattern);

  const iconBtn =
    "easy-iconbtn inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-control text-text-muted hover:bg-surface-2";

  return (
    <section>
      <GroupHead title={t("modelRoutingTitle")} count={mappings.length || undefined} />
      <Rows>
        <div data-easy="row" className="flex items-center gap-3 px-4 py-3">
          <p className="min-w-0 flex-1 text-[12.5px] leading-snug text-text-muted">
            {t("modelRoutingDesc")}
          </p>
          {!adding && (
            <Button variant="primary" icon="add" onClick={() => setAdding(true)}>
              {t("addRule")}
            </Button>
          )}
        </div>

        {adding && (
          <>
            <FieldBlock title={t("pattern")} sub={t("patternHint")}>
              <Input
                value={pattern}
                onChange={(e) => setPattern(e.target.value)}
                placeholder="claude-sonnet*"
              />
              {patternIsPaidOnly && (
                <p className="mt-1.5 text-[12.5px] text-warning">
                  {t("paidModelPatternWarning") ||
                    "This pattern only matches paid models — enable paid models or adjust the pattern."}
                </p>
              )}
            </FieldBlock>
            <FieldBlock title={t("routeToCombo")}>
              <Select
                value={comboId}
                onChange={(e) => setComboId(e.target.value)}
                placeholder={t("selectCombo")}
                options={combos.map((c) => ({ value: c.id, label: c.name }))}
              />
            </FieldBlock>
            <FieldBlock title={t("priority")} sub={t("priorityHint")}>
              <Input
                type="number"
                value={priority}
                onChange={(e) => setPriority(Number(e.target.value))}
                className="w-28"
              />
            </FieldBlock>
            <FieldBlock title={t("description")}>
              <Input
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Route Opus models to frontier combo"
              />
            </FieldBlock>
            <div data-easy="row" className="flex items-center gap-2 px-4 py-3">
              <Button
                variant="primary"
                onClick={handleSave}
                disabled={saving || !pattern.trim() || !comboId || patternIsPaidOnly}
              >
                {editingId ? t("update") : t("save")}
              </Button>
              <Button variant="secondary" onClick={resetForm}>
                {t("cancel")}
              </Button>
            </div>
          </>
        )}

        {loading ? (
          <p data-easy="row" className="px-4 py-3 text-[12.5px] text-text-muted">
            {t("loading")}
          </p>
        ) : mappings.length === 0 ? (
          <div data-easy="row" className="px-4 py-3">
            <p className="text-[13.5px] font-[550] text-text-main">{t("noRoutingRules")}</p>
            <p className="mt-0.5 text-[12.5px] leading-snug text-text-muted">
              {t("routingRuleHint")}
            </p>
          </div>
        ) : (
          mappings.map((m) => (
            <div
              key={m.id}
              data-easy="row"
              className={`flex flex-col gap-1 px-4 py-2.5 sm:flex-row sm:items-center sm:gap-3 ${
                m.enabled ? "" : "opacity-60"
              }`}
            >
              <div className="min-w-0 flex-1">
                <span className="block break-all font-mono text-[13px] text-text-main">
                  {m.pattern}
                </span>
                <span className="block text-[12.5px] text-text-muted">
                  → {m.comboName || m.comboId.slice(0, 8)} · P{m.priority}
                  {m.description ? ` · ${m.description}` : ""}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Toggle
                  checked={m.enabled}
                  onChange={() => handleToggle(m)}
                  ariaLabel={m.enabled ? t("disable") : t("enable")}
                />
                <button
                  type="button"
                  onClick={() => handleEdit(m)}
                  className={`${iconBtn} hover:text-text-main`}
                  title={tc("edit")}
                  aria-label={tc("edit")}
                >
                  <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                    edit
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => handleDelete(m.id)}
                  className={`${iconBtn} hover:text-error`}
                  title={tc("delete")}
                  aria-label={tc("delete")}
                >
                  <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                    delete
                  </span>
                </button>
              </div>
            </div>
          ))
        )}
      </Rows>
    </section>
  );
}
