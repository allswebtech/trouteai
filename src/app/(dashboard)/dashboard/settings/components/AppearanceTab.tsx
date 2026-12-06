"use client";

import { useState, useEffect } from "react";
import { Button } from "@/shared/components";
import { Rows, GroupHead, Fold, SwitchRow, FieldBlock } from "@/shared/components/easy";
import { useTheme } from "@/shared/hooks/useTheme";
import useThemeStore, { COLOR_THEMES } from "@/store/themeStore";
import { cn } from "@/shared/utils/cn";
import { useTranslations } from "next-intl";
import {
  COMBO_CONFIG_MODE_SETTING_KEY,
  normalizeComboConfigMode,
  type ComboConfigMode,
} from "@/shared/constants/comboConfigMode";
import { PIN_PROVIDER_QUOTA_TO_HOME_KEY } from "@/shared/constants/homeWidgets";
import AccountEmailVisibilitySetting from "./AccountEmailVisibilitySetting";

export default function AppearanceTab() {
  const { theme, setTheme } = useTheme();
  const { colorTheme, customColor, setColorTheme, setCustomColorTheme } = useThemeStore();
  const t = useTranslations("settings");

  const [settings, setSettings] = useState<Record<string, any>>({});
  const [loading, setLoading] = useState(true);
  const [uploadError, setUploadError] = useState<{
    target: "logo" | "favicon";
    message: string;
  } | null>(null);
  const [customThemeColor, setCustomThemeColor] = useState(customColor || "#4f46e5");
  const isValidHex = /^#([0-9a-fA-F]{6})$/.test(
    customThemeColor.startsWith("#") ? customThemeColor : `#${customThemeColor}`
  );
  const pinProviderQuotaToHome = settings.pinProviderQuotaToHome === true;
  const showProviderTopologyOnHome = settings.showProviderTopologyOnHome !== false;
  const autoRefreshProviderQuota = settings.autoRefreshProviderQuota === true;
  const autoRefreshProviderQuotaInterval = Number.isFinite(
    settings.autoRefreshProviderQuotaInterval
  )
    ? Number(settings.autoRefreshProviderQuotaInterval)
    : 180;
  const comboConfigMode = normalizeComboConfigMode(settings[COMBO_CONFIG_MODE_SETTING_KEY]);

  const getSettingsLabel = (key: string, fallback: string) =>
    typeof t.has === "function" && t.has(key) ? t(key) : fallback;

  useEffect(() => {
    const unsubscribe = useThemeStore.subscribe((state) => {
      if (state.customColor && state.customColor !== customThemeColor) {
        setCustomThemeColor(state.customColor);
      }
    });
    return unsubscribe;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const themeOptionLabels: Record<string, string> = {
    light: t("themeLight"),
    dark: t("themeDark"),
    system: t("themeSystem"),
  };

  useEffect(() => {
    fetch("/api/settings")
      .then((res) => {
        if (!res.ok) {
          throw new Error(`HTTP error ${res.status}`);
        }
        return res.json();
      })
      .then((data) => {
        setSettings(data);
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, []);

  // Answers whether the setting was saved, so an upload the route refuses can say so.
  const updateSetting = async (key: string, value: any): Promise<boolean> => {
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [key]: value }),
      });
      if (res.ok) {
        setSettings((prev) => ({ ...prev, [key]: value }));
      }
      return res.ok;
    } catch (err) {
      console.error("Failed to update", key, err);
      return false;
    }
  };

  const presetThemes = [
    { id: "trouteai", color: COLOR_THEMES.trouteai, label: "TRouteAI" },
    { id: "coral", color: COLOR_THEMES.coral, label: t("themeCoral") },
    { id: "red", color: COLOR_THEMES.red, label: t("themeRed") },
    { id: "green", color: COLOR_THEMES.green, label: t("themeGreen") },
    { id: "violet", color: COLOR_THEMES.violet, label: t("themeViolet") },
    { id: "orange", color: COLOR_THEMES.orange, label: t("themeOrange") },
    { id: "cyan", color: COLOR_THEMES.cyan, label: t("themeCyan") },
  ];

  const comboConfigModeOptions: Array<{
    id: ComboConfigMode;
    icon: string;
    title: string;
    description: string;
  }> = [
    {
      id: "guided",
      icon: "route",
      title: getSettingsLabel("comboConfigModeGuided", "Guided"),
      description: getSettingsLabel(
        "comboConfigModeGuidedDesc",
        "Use the current step-by-step combo builder."
      ),
    },
    {
      id: "expert",
      icon: "tune",
      title: getSettingsLabel("comboConfigModeExpert", "Expert"),
      description: getSettingsLabel(
        "comboConfigModeExpertDesc",
        "Show every combo option on one page and enable direct model entry."
      ),
    },
  ];

  const quotaRefreshInterval = Number.isFinite(autoRefreshProviderQuotaInterval)
    ? Math.min(3600, Math.max(10, Math.floor(autoRefreshProviderQuotaInterval)))
    : 180;

  return (
    <div>
      <GroupHead title={t("appearanceColours")} />
      <Rows>
        <FieldBlock title={t("appearanceMode")}>
          <div
            role="tablist"
            aria-label={t("themeSelectionAria")}
            className="flex w-full p-1 rounded-lg bg-surface-2"
          >
            {["light", "dark", "system"].map((option) => (
              <button
                key={option}
                role="tab"
                aria-selected={theme === option}
                onClick={() => setTheme(option)}
                className={cn(
                  "flex min-h-11 flex-1 items-center justify-center gap-1.5 px-2 rounded-md text-sm font-medium transition-all",
                  theme === option
                    ? "bg-surface text-text-main shadow-sm"
                    : "text-text-muted hover:text-text-main"
                )}
              >
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                  {option === "light" ? "light_mode" : option === "dark" ? "dark_mode" : "contrast"}
                </span>
                <span>{themeOptionLabels[option] || option}</span>
              </button>
            ))}
          </div>
        </FieldBlock>
        <FieldBlock title={t("themeAccent")} sub={t("themeAccentDesc")}>
          <div className="grid grid-cols-2 gap-2 mb-3">
            {presetThemes.map((item) => {
              const active = colorTheme === item.id;
              return (
                <button
                  key={item.id}
                  onClick={() => setColorTheme(item.id)}
                  className={cn(
                    "flex min-h-11 items-center gap-2 px-3 rounded-lg border transition-colors",
                    active
                      ? "border-primary bg-primary/10 text-primary-text"
                      : "border-border hover:bg-surface/50 text-text-main"
                  )}
                >
                  <span
                    className="size-4 shrink-0 rounded-full border border-border"
                    style={{ backgroundColor: item.color }}
                  />
                  <span className="truncate text-sm font-medium">{item.label}</span>
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-2">
            <input
              type="color"
              value={customThemeColor}
              onChange={(e) => setCustomThemeColor(e.target.value)}
              className="h-11 w-12 shrink-0 rounded border border-border bg-surface cursor-pointer"
              aria-label={t("themeCustom")}
            />
            <input
              type="text"
              value={customThemeColor}
              onChange={(e) => setCustomThemeColor(e.target.value)}
              placeholder="#4f46e5"
              maxLength={7}
              className={`flex-1 min-w-0 h-11 px-3 rounded-lg bg-surface border text-sm text-text-main focus:outline-none ${isValidHex ? "border-border focus:border-primary" : "border-error focus:border-error"}`}
            />
            <Button onClick={() => setCustomColorTheme(customThemeColor)} disabled={!isValidHex}>
              {t("themeCreate")}
            </Button>
          </div>
        </FieldBlock>
      </Rows>

      <GroupHead title={t("appearanceHome")} />
      <Rows>
        <SwitchRow
          title={getSettingsLabel("homeProviderQuotaLimits", "Provider Quota Limits")}
          sub={getSettingsLabel(
            "homeProviderQuotaLimitsDesc",
            "Pin the Provider Quota status container (with Refresh All button) to the top of the Home page."
          )}
          checked={pinProviderQuotaToHome}
          onChange={(checked) => updateSetting(PIN_PROVIDER_QUOTA_TO_HOME_KEY, checked)}
          disabled={loading}
        />
        <SwitchRow
          title={getSettingsLabel("homeProviderTopology", "Provider Topology")}
          sub={getSettingsLabel(
            "homeProviderTopologyDesc",
            "Show the Provider Topology on the Home page."
          )}
          checked={showProviderTopologyOnHome}
          onChange={(checked) => updateSetting("showProviderTopologyOnHome", checked)}
          disabled={loading}
        />
        <SwitchRow
          title={getSettingsLabel("providerQuotaAutoRefreshToggle", "Automatic refresh")}
          sub={getSettingsLabel(
            "providerQuotaAutoRefreshToggleDesc",
            "Refresh the quota view every few minutes while the page is visible."
          )}
          checked={autoRefreshProviderQuota}
          onChange={async (checked) => {
            if (checked && !settings.autoRefreshProviderQuotaInterval) {
              await updateSetting("autoRefreshProviderQuotaInterval", 180);
            }
            await updateSetting("autoRefreshProviderQuota", checked);
          }}
          disabled={loading}
        />
        <FieldBlock
          title={getSettingsLabel("providerQuotaAutoRefreshInterval", "Refresh interval")}
          sub={getSettingsLabel(
            "providerQuotaAutoRefreshIntervalDesc",
            "How often the quota view should refresh, in seconds."
          )}
        >
          <div className="flex items-center gap-2">
            <input
              type="number"
              min={10}
              max={3600}
              step={10}
              value={quotaRefreshInterval}
              onChange={async (e) => {
                const next = Math.min(3600, Math.max(10, Number(e.target.value) || 180));
                await updateSetting("autoRefreshProviderQuotaInterval", next);
              }}
              disabled={loading || !autoRefreshProviderQuota}
              aria-label={getSettingsLabel("providerQuotaAutoRefreshInterval", "Refresh interval")}
              className="h-11 w-28 px-3 rounded-lg bg-surface border border-border text-sm text-text-main focus:outline-none focus:border-primary disabled:opacity-50"
            />
            <span className="text-xs text-text-muted">{t("seconds")}</span>
          </div>
        </FieldBlock>
      </Rows>

      <GroupHead title={t("appearanceCombos")} />
      <Rows>
        <FieldBlock
          title={getSettingsLabel("comboConfigMode", "Combo configuration mode")}
          sub={getSettingsLabel(
            "comboConfigModeDesc",
            "Choose how the combo create and edit dialog is organized."
          )}
        >
          <div
            role="radiogroup"
            aria-label={getSettingsLabel("comboConfigMode", "Combo configuration mode")}
            className="grid grid-cols-1 gap-2"
          >
            {comboConfigModeOptions.map((option) => {
              const active = comboConfigMode === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={loading}
                  onClick={() => updateSetting(COMBO_CONFIG_MODE_SETTING_KEY, option.id)}
                  className={cn(
                    "flex min-h-11 items-start gap-3 rounded-lg border p-3 text-left transition-colors disabled:opacity-60",
                    active
                      ? "border-primary bg-primary/10 text-primary-text"
                      : "border-border bg-surface/40 text-text-main hover:border-primary/40"
                  )}
                >
                  <span className="material-symbols-outlined mt-0.5 text-[20px]" aria-hidden="true">
                    {option.icon}
                  </span>
                  <span className="min-w-0">
                    <span className="block text-sm font-semibold">{option.title}</span>
                    <span
                      className={cn(
                        "mt-0.5 block text-xs",
                        active ? "text-primary-text/80" : "text-text-muted"
                      )}
                    >
                      {option.description}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </FieldBlock>
      </Rows>

      <GroupHead title={t("appearancePrivacy")} />
      <Rows>
        <AccountEmailVisibilitySetting />
        <SwitchRow
          title={t("hideHealthLogs")}
          sub={t("hideHealthLogsDesc")}
          checked={settings.hideHealthCheckLogs === true}
          onChange={() => updateSetting("hideHealthCheckLogs", !settings.hideHealthCheckLogs)}
          disabled={loading}
        />
      </Rows>

      <Fold title={t("whitelabeling")}>
        <div className="px-4 pb-4">
          <p className="mb-4 text-sm text-text-muted">{t("whitelabelingDesc")}</p>
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <div>
                <p className="font-medium">{t("appName")}</p>
                <p className="text-sm text-text-muted">{t("appNameDesc")}</p>
              </div>
              <input
                type="text"
                value={settings.instanceName || "TRouteAI"}
                onChange={(e) => updateSetting("instanceName", e.target.value)}
                placeholder="TRouteAI"
                maxLength={100}
                className="h-11 px-3 rounded-lg bg-surface border border-border text-sm text-text-main focus:outline-none focus:border-primary w-full"
              />
            </div>

            <div className="flex flex-col gap-2">
              <div>
                <p className="font-medium">{t("customLogo")}</p>
                <p className="text-sm text-text-muted">{t("customLogoDesc")}</p>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={settings.customLogoUrl || ""}
                  onChange={(e) => updateSetting("customLogoUrl", e.target.value)}
                  className="flex-1 h-11 px-3 rounded-lg bg-surface border border-border text-sm text-text-main focus:outline-none focus:border-primary"
                  placeholder="https://example.com/logo.png"
                  maxLength={2000}
                />
                {(settings.customLogoUrl || settings.customLogoBase64) && (
                  <img
                    src={settings.customLogoBase64 || settings.customLogoUrl}
                    alt={t("appearanceLogoPreviewAlt")}
                    className="h-10 w-10 rounded border border-border object-contain bg-surface"
                    onError={(e) => {
                      e.currentTarget.style.display = "none";
                    }}
                  />
                )}
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <p className="font-medium">{t("uploadLogo")}</p>
              <div className="flex items-center gap-2">
                <label className="flex items-center gap-2 min-h-11 px-4 py-2 rounded-lg bg-surface border border-border text-sm text-text-main cursor-pointer hover:bg-surface/80 transition-colors">
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/svg+xml,image/gif,image/webp"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) {
                        if (file.size > 500 * 1024) {
                          setUploadError({ target: "logo", message: t("logoFileTooLarge") });
                          return;
                        }
                        const validTypes = [
                          "image/png",
                          "image/jpeg",
                          "image/svg+xml",
                          "image/gif",
                          "image/webp",
                        ];
                        if (!validTypes.includes(file.type)) {
                          setUploadError({ target: "logo", message: t("invalidLogoFileType") });
                          return;
                        }
                        setUploadError(null);
                        const reader = new FileReader();
                        reader.onerror = () => {
                          setUploadError({ target: "logo", message: t("failedToReadFile") });
                        };
                        reader.onload = async (event) => {
                          const base64 = event.target?.result as string;
                          // The route takes a logo of at most 100000 characters (about 73 KB).
                          if (!(await updateSetting("customLogoBase64", base64))) {
                            setUploadError({ target: "logo", message: t("saveFailed") });
                          }
                        };
                        reader.readAsDataURL(file);
                      }
                    }}
                    className="hidden"
                  />
                  <span className="material-symbols-outlined text-[18px]">upload</span>
                  <span>{t("uploadLogo")}</span>
                </label>
                <Button
                  variant="secondary"
                  onClick={() => {
                    updateSetting("customLogoUrl", "");
                    updateSetting("customLogoBase64", "");
                  }}
                >
                  {t("resetLogo")}
                </Button>
              </div>
              {uploadError?.target === "logo" && (
                <p className="text-sm text-error">{uploadError.message}</p>
              )}
              {(settings.customLogoBase64 || settings.customLogoUrl) && (
                <div className="mt-2 p-3 bg-surface-2 rounded-lg">
                  <p className="text-xs text-text-muted mb-2">{t("logoPreview")}</p>
                  <img
                    src={settings.customLogoBase64 || settings.customLogoUrl}
                    alt={t("appearanceLogoPreviewAlt")}
                    className="h-12 w-auto max-w-full rounded"
                  />
                </div>
              )}
            </div>

            <div className="flex flex-col gap-2 pt-4 border-t border-border">
              <div>
                <p className="font-medium">{t("customFavicon")}</p>
                <p className="text-sm text-text-muted">{t("customFaviconDesc")}</p>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={settings.customFaviconUrl || ""}
                  onChange={(e) => updateSetting("customFaviconUrl", e.target.value)}
                  className="flex-1 h-11 px-3 rounded-lg bg-surface border border-border text-sm text-text-main focus:outline-none focus:border-primary"
                  placeholder="https://example.com/favicon.ico"
                  maxLength={2000}
                />
                {(settings.customFaviconUrl || settings.customFaviconBase64) && (
                  <img
                    src={settings.customFaviconBase64 || settings.customFaviconUrl}
                    alt={t("appearanceFaviconPreviewAlt")}
                    className="h-10 w-10 rounded border border-border object-contain bg-surface"
                    onError={(e) => {
                      e.currentTarget.style.display = "none";
                    }}
                  />
                )}
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <p className="font-medium">{t("uploadFavicon")}</p>
              <div className="flex items-center gap-2">
                <label className="flex items-center gap-2 min-h-11 px-4 py-2 rounded-lg bg-surface border border-border text-sm text-text-main cursor-pointer hover:bg-surface/80 transition-colors">
                  <input
                    type="file"
                    accept="image/png,image/x-icon,image/svg+xml,image/gif,image/webp"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) {
                        if (file.size > 50 * 1024) {
                          setUploadError({
                            target: "favicon",
                            message: t("faviconFileTooLarge"),
                          });
                          return;
                        }
                        const validTypes = [
                          "image/png",
                          "image/x-icon",
                          "image/svg+xml",
                          "image/gif",
                          "image/webp",
                        ];
                        if (!validTypes.includes(file.type)) {
                          setUploadError({
                            target: "favicon",
                            message: t("invalidFaviconFileType"),
                          });
                          return;
                        }
                        setUploadError(null);
                        const reader = new FileReader();
                        reader.onerror = () => {
                          setUploadError({ target: "favicon", message: t("failedToReadFile") });
                        };
                        reader.onload = async (event) => {
                          const base64 = event.target?.result as string;
                          // The route takes a favicon of at most 50000 characters (about 36 KB).
                          if (!(await updateSetting("customFaviconBase64", base64))) {
                            setUploadError({ target: "favicon", message: t("saveFailed") });
                          }
                        };
                        reader.readAsDataURL(file);
                      }
                    }}
                    className="hidden"
                  />
                  <span className="material-symbols-outlined text-[18px]">upload</span>
                  <span>{t("uploadFavicon")}</span>
                </label>
                <Button
                  variant="secondary"
                  onClick={() => {
                    updateSetting("customFaviconUrl", "");
                    updateSetting("customFaviconBase64", "");
                  }}
                >
                  {t("resetFavicon")}
                </Button>
              </div>
              {uploadError?.target === "favicon" && (
                <p className="text-sm text-error">{uploadError.message}</p>
              )}
              {(settings.customFaviconBase64 || settings.customFaviconUrl) && (
                <div className="mt-2 p-3 bg-surface-2 rounded-lg">
                  <p className="text-xs text-text-muted mb-2">{t("faviconPreview")}</p>
                  <img
                    src={settings.customFaviconBase64 || settings.customFaviconUrl}
                    alt={t("appearanceFaviconPreviewAlt")}
                    className="h-8 w-8 rounded"
                  />
                </div>
              )}
            </div>
          </div>
        </div>
      </Fold>
    </div>
  );
}
