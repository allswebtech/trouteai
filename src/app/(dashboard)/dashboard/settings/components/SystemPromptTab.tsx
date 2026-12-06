"use client";

import { useState, useEffect, useRef } from "react";
import { Rows, GroupHead, SwitchRow, FieldBlock } from "@/shared/components/easy";
import { useTranslations } from "next-intl";

export default function SystemPromptTab() {
  const [config, setConfig] = useState({ enabled: false, prefixPrompt: "", suffixPrompt: "" });
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState("");
  const [debounceTimer, setDebounceTimer] = useState(null);
  const configRef = useRef(config);
  const t = useTranslations("settings");

  useEffect(() => {
    fetch("/api/settings/system-prompt")
      .then((res) => res.json())
      .then((data) => {
        setConfig({
          enabled: data?.enabled ?? false,
          prefixPrompt: data?.prefixPrompt ?? "",
          suffixPrompt: data?.suffixPrompt ?? "",
        });
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, []);

  const save = async (updates) => {
    const newConfig = { ...configRef.current, ...updates };
    setConfig(newConfig);
    configRef.current = newConfig;
    setStatus("");
    try {
      const res = await fetch("/api/settings/system-prompt", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(newConfig),
      });
      if (res.ok) {
        setStatus("saved");
        setTimeout(() => setStatus(""), 2000);
      } else {
        // A refused save (signed out, a value the route refuses) is not "saved".
        setStatus("error");
      }
    } catch {
      setStatus("error");
    }
  };

  const handleFieldChange = (field, text) => {
    const updated = { ...configRef.current, [field]: text };
    setConfig(updated);
    configRef.current = updated;
    if (debounceTimer) clearTimeout(debounceTimer);
    setDebounceTimer(
      setTimeout(() => {
        save({ [field]: text });
      }, 800)
    );
  };

  return (
    <section>
      <GroupHead title={t("globalSystemPrompt")} />
      <Rows>
        <SwitchRow
          title={t("globalSystemPrompt")}
          sub={status === "saved" ? t("saved") : status === "error" ? t("saveFailed") : undefined}
          checked={config.enabled}
          onChange={() => save({ enabled: !config.enabled })}
          disabled={loading}
        />
        {config.enabled && (
          <>
        <FieldBlock title={t("beforePromptLabel")} sub={t("beforePromptDesc")}>
          <textarea
            value={config.prefixPrompt}
            onChange={(e) => handleFieldChange("prefixPrompt", e.target.value)}
            placeholder={t("beforePromptPlaceholder")}
            rows={6}
            className="min-h-[140px] w-full resize-y rounded-control border border-border bg-surface px-3 py-2 text-sm placeholder:text-text-muted"
            disabled={loading}
          />
          <p className="mt-1 text-end text-xs tabular-nums text-text-muted">
            {t("chars", { count: config.prefixPrompt.length })}
          </p>
        </FieldBlock>
        <FieldBlock title={t("afterPromptLabel")} sub={t("afterPromptDesc")}>
          <textarea
            value={config.suffixPrompt}
            onChange={(e) => handleFieldChange("suffixPrompt", e.target.value)}
            placeholder={t("afterPromptPlaceholder")}
            rows={6}
            className="min-h-[140px] w-full resize-y rounded-control border border-border bg-surface px-3 py-2 text-sm placeholder:text-text-muted"
            disabled={loading}
          />
          <p className="mt-1 text-end text-xs tabular-nums text-text-muted">
            {t("chars", { count: config.suffixPrompt.length })}
          </p>
        </FieldBlock>
          </>
        )}
      </Rows>
    </section>
  );
}
