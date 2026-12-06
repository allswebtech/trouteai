"use client";

import { useState, useEffect } from "react";
import type { ReactNode } from "react";
import { Button, Input } from "@/shared/components";
import { Rows, GroupHead, FieldBlock } from "@/shared/components/easy";
import { useTranslations } from "next-intl";

const MODES = [
  { value: "disabled", labelKey: "ipModeDisabled", icon: "block" },
  { value: "blacklist", labelKey: "ipModeBlacklist", icon: "do_not_disturb" },
  { value: "whitelist", labelKey: "ipModeWhitelist", icon: "verified_user" },
  { value: "whitelist-priority", labelKey: "ipModeWhitelistPriority", icon: "priority_high" },
];

/** The addresses group; `children` are more rows of the same group (browser origins). */
export default function IPFilterSection({ children }: { children?: ReactNode }) {
  const [config, setConfig] = useState({
    enabled: false,
    mode: "blacklist",
    blacklist: [],
    whitelist: [],
    tempBans: [],
  });
  const [loading, setLoading] = useState(true);
  const [newIP, setNewIP] = useState("");
  const [listTarget, setListTarget] = useState("blacklist");
  const t = useTranslations("settings");

  useEffect(() => {
    loadConfig();
  }, []);

  const loadConfig = async () => {
    try {
      const res = await fetch("/api/settings/ip-filter");
      if (res.ok) setConfig(await res.json());
    } catch {
    } finally {
      setLoading(false);
    }
  };

  const updateConfig = async (updates) => {
    try {
      const res = await fetch("/api/settings/ip-filter", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(updates),
      });
      if (res.ok) setConfig(await res.json());
    } catch {}
  };

  const setMode = (mode) => {
    if (mode === "disabled") {
      updateConfig({ enabled: false });
    } else {
      updateConfig({ enabled: true, mode });
    }
  };

  // A button passes its own list: the state it sets is read only on the next render.
  const addIP = (target = listTarget) => {
    if (!newIP.trim()) return;
    const key = target === "blacklist" ? "addBlacklist" : "addWhitelist";
    updateConfig({ [key]: newIP.trim() });
    setNewIP("");
  };

  const removeIP = (ip, list) => {
    const key = list === "blacklist" ? "removeBlacklist" : "removeWhitelist";
    updateConfig({ [key]: ip });
  };

  const removeBan = (ip) => updateConfig({ removeBan: ip });

  const activeMode = !config.enabled ? "disabled" : config.mode;

  const removeBtn = (label: string, icon: string, onClick: () => void, cls = "") => (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className={`easy-iconbtn inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-control text-text-muted hover:bg-surface-2 ${cls}`}
    >
      <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
        {icon}
      </span>
    </button>
  );

  const ipRows = (list: string[], kind: "blacklist" | "whitelist") =>
    list.length > 0 && (
      <>
        <p data-easy="row" className="px-4 pb-1 pt-3 text-xs font-[650] text-text-muted">
          {kind === "blacklist"
            ? t("blocked", { count: list.length })
            : t("allowed", { count: list.length })}
        </p>
        {list.map((ip) => (
          <div
            key={`${kind}:${ip}`}
            data-easy="row"
            className="flex min-h-12 items-center gap-2 ps-4 pe-1"
          >
            <span
              className={`min-w-0 flex-1 break-all font-mono text-[13px] ${kind === "blacklist" ? "text-error" : "text-success"}`}
            >
              {ip}
            </span>
            {removeBtn(`${t("remove")} ${ip}`, "close", () => removeIP(ip, kind))}
          </div>
        ))}
      </>
    );

  return (
    <section>
      <GroupHead title={t("networkGroup")} />
      <Rows>
        <FieldBlock title={t("ipAccessControl")} sub={t("ipAccessControlDesc")}>
          <div
            role="radiogroup"
            aria-label={t("ipAccessControl")}
            className="grid grid-cols-2 gap-2 wide:grid-cols-4"
          >
            {MODES.map((m) => (
              <button
                key={m.value}
                type="button"
                role="radio"
                aria-checked={activeMode === m.value}
                onClick={() => setMode(m.value)}
                disabled={loading}
                className={`flex min-h-11 items-center justify-center gap-2 rounded-control border px-3 py-2 text-center text-[13px] font-medium transition-all ${
                  activeMode === m.value
                    ? "border-primary/50 bg-primary/5 text-primary-text ring-1 ring-primary/20"
                    : "border-border-strong text-text-muted hover:bg-surface-2"
                }`}
              >
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                  {m.icon}
                </span>
                {t(m.labelKey)}
              </button>
            ))}
          </div>
        </FieldBlock>

        {config.enabled && (
          <FieldBlock title={t("addIpAddress")}>
            <Input
              placeholder={t("ipAddressPlaceholder")}
              value={newIP}
              onChange={(e) => setNewIP(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && addIP()}
            />
            <div className="mt-2.5 flex gap-2">
              <Button
                variant={listTarget === "blacklist" ? "danger" : "secondary"}
                className="flex-1"
                onClick={() => {
                  setListTarget("blacklist");
                  if (newIP.trim()) addIP("blacklist");
                }}
              >
                {t("block")}
              </Button>
              <Button
                variant={listTarget === "whitelist" ? "primary" : "secondary"}
                className="flex-1"
                onClick={() => {
                  setListTarget("whitelist");
                  if (newIP.trim()) addIP("whitelist");
                }}
              >
                {t("allow")}
              </Button>
            </div>
          </FieldBlock>
        )}

        {config.enabled && ipRows(config.blacklist, "blacklist")}
        {config.enabled && ipRows(config.whitelist, "whitelist")}

        {config.enabled && config.tempBans.length > 0 && (
          <>
            <p data-easy="row" className="px-4 pb-1 pt-3 text-xs font-[650] text-text-muted">
              {t("temporaryBans", { count: config.tempBans.length })}
            </p>
            {config.tempBans.map((ban) => (
              <div
                key={ban.ip}
                data-easy="row"
                className="flex min-h-12 items-center gap-2 ps-4 pe-1"
              >
                <span className="min-w-0 flex-1">
                  <span className="block break-all font-mono text-[13px] text-warning">
                    {ban.ip}
                  </span>
                  <span className="block break-words text-[12.5px] text-text-muted">
                    {ban.reason} · {t("minLeft", { min: Math.ceil(ban.remainingMs / 60000) })}
                  </span>
                </span>
                {removeBtn(`${t("remove")} ${ban.ip}`, "delete", () => removeBan(ban.ip))}
              </div>
            ))}
          </>
        )}

        {children}
      </Rows>
    </section>
  );
}
