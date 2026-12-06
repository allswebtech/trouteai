"use client";
import { useState, useEffect, useCallback, useRef } from "react";
import { Card, Button, ProxyConfigModal } from "@/shared/components";
import { Rows, Row, SwitchRow } from "@/shared/components/easy";
import { useTranslations } from "next-intl";
import { extractApiErrorMessage } from "@/shared/http/apiErrorMessage";

type GlobalProxyConfig = { type: string; host: string; port: number } | null;

type HealthcheckResult = {
  proxyUrl: string;
  ok: boolean;
  latencyMs: number | null;
};

type HealthcheckSummary = {
  total: number;
  working: number;
  failed: number;
};

export default function GlobalConfigTab() {
  const [proxyModalOpen, setProxyModalOpen] = useState(false);
  const [globalProxy, setGlobalProxy] = useState<GlobalProxyConfig>(null);
  const [perKeyProxyEnabled, setPerKeyProxyEnabled] = useState(false);
  const [perKeyLoading, setPerKeyLoading] = useState(true);
  const [targetUrl, setTargetUrl] = useState("https://api.openai.com/v1/models");
  const [testing, setTesting] = useState(false);
  const [results, setResults] = useState<HealthcheckResult[] | null>(null);
  const [summary, setSummary] = useState<HealthcheckSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const t = useTranslations("settings");
  const tc = useTranslations("common");

  const loadGlobalProxy = useCallback(async () => {
    try {
      const res = await fetch("/api/settings/proxy?level=global");
      if (res.ok) {
        const data = await res.json();
        setGlobalProxy(data.proxy || null);
      }
    } catch {}
  }, []);

  const loadPerKeyProxyEnabled = useCallback(async () => {
    try {
      const res = await fetch("/api/settings", { cache: "no-store" });
      if (res.ok) {
        const data = await res.json();
        if (mountedRef.current) setPerKeyProxyEnabled(data.perKeyProxyEnabled === true);
      }
    } catch {
      /* leave default */
    } finally {
      if (mountedRef.current) setPerKeyLoading(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    loadGlobalProxy();
    loadPerKeyProxyEnabled();
    return () => {
      mountedRef.current = false;
    };
  }, [loadGlobalProxy, loadPerKeyProxyEnabled]);

  const handleTogglePerKeyProxyEnabled = async () => {
    const newValue = !perKeyProxyEnabled;
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ perKeyProxyEnabled: newValue }),
      });
      if (res.ok) {
        setPerKeyProxyEnabled(newValue);
      }
    } catch (err) {
      console.error("Failed to update per-key proxy setting:", err);
    }
  };

  const runHealthcheck = async () => {
    setTesting(true);
    setResults(null);
    setSummary(null);
    setError(null);

    try {
      const res = await fetch("/api/proxy-fallback/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetUrl }),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: "Request failed" }));
        setError(extractApiErrorMessage(err, `HTTP ${res.status}`));
        return;
      }

      const data = await res.json();
      setResults(data.results);
      setSummary(data.summary);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t("healthcheckFailed"));
    } finally {
      setTesting(false);
    }
  };

  return (
    <>
      <Rows>
        <Row
          icon="vpn_lock"
          title={t("globalProxy")}
          sub={
            globalProxy
              ? `${globalProxy.type}://${globalProxy.host}:${globalProxy.port}`
              : t("noGlobalProxy")
          }
          action={{
            label: globalProxy ? tc("edit") : t("configure"),
            onClick: () => {
              loadGlobalProxy();
              setProxyModalOpen(true);
            },
          }}
        />
        <SwitchRow
          title={t("perKeyProxyEnabled")}
          sub={t("perKeyProxyEnabledDesc")}
          checked={perKeyProxyEnabled}
          disabled={perKeyLoading}
          onChange={handleTogglePerKeyProxyEnabled}
        />
      </Rows>
      <p className="mx-1 mt-2 text-[12.5px] leading-snug text-text-muted">{t("globalProxyDesc")}</p>

      <Card className="p-0 overflow-hidden">
        <div className="p-6">
          <div className="flex items-center gap-2 mb-4">
            <span className="material-symbols-outlined text-xl text-text-muted" aria-hidden="true">
              network_check
            </span>
            <h2 className="text-sm font-semibold text-text-main">{t("bulkHealthcheck")}</h2>
          </div>
          <p className="text-sm text-text-muted mb-4">{t("bulkHealthcheckDesc")}</p>
          <div className="mb-4 flex flex-wrap items-center gap-3">
            <input
              type="text"
              value={targetUrl}
              onChange={(e) => setTargetUrl(e.target.value)}
              placeholder="https://api.openai.com/v1/models"
              className="min-h-11 min-w-0 flex-1 basis-full px-3 py-2 rounded-control bg-surface-2 border border-border text-sm font-mono focus:outline-none focus:ring-2 focus:ring-primary/50"
            />
            <Button
              size="sm"
              variant="primary"
              icon={testing ? "refresh" : "play_arrow"}
              disabled={testing}
              onClick={runHealthcheck}
            >
              {testing ? t("healthcheckTesting") : t("healthcheckAll")}
            </Button>
          </div>

          {error && (
            <div className="p-3 rounded-lg bg-error/10 border border-error/30 text-sm text-error">
              {error}
            </div>
          )}

          {testing && !results && (
            <div className="flex items-center gap-2 text-sm text-text-muted py-2">
              <span className="material-symbols-outlined animate-spin text-lg">refresh</span>
              {t("healthcheckTestingAll")}
            </div>
          )}

          {summary && (
            <div className="flex items-center gap-4 mb-3 text-sm">
              <span className="text-text-muted">
                {t("healthcheckTotal")}: <strong>{summary.total}</strong>
              </span>
              <span className="text-success">
                {t("healthcheckWorking")}: <strong>{summary.working}</strong>
              </span>
              <span className="text-error">
                {t("healthcheckFailedLabel")}: <strong>{summary.failed}</strong>
              </span>
            </div>
          )}

          {results && results.length > 0 && (
            <div className="max-h-64 overflow-y-auto rounded-lg border border-border">
              <table className="w-full text-xs">
                <thead>
                  <tr className="bg-surface-2">
                    <th className="text-left px-3 py-2 font-medium text-text-muted">
                      {t("healthcheckStatus")}
                    </th>
                    <th className="text-left px-3 py-2 font-medium text-text-muted">
                      {t("healthcheckProxyUrl")}
                    </th>
                    <th className="text-right px-3 py-2 font-medium text-text-muted">
                      {t("healthcheckLatency")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {results.map((r, i) => (
                    <tr key={i} className="border-t border-border">
                      <td className="px-3 py-1.5">
                        {r.ok ? (
                          <span className="text-success text-sm">✓</span>
                        ) : (
                          <span className="text-error text-sm">✗</span>
                        )}
                      </td>
                      <td className="px-3 py-1.5 font-mono truncate max-w-xs">{r.proxyUrl}</td>
                      <td className="px-3 py-1.5 text-right text-text-muted">
                        {r.latencyMs !== null ? `${r.latencyMs}ms` : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </Card>

      <ProxyConfigModal
        isOpen={proxyModalOpen}
        onClose={() => setProxyModalOpen(false)}
        level="global"
        levelLabel={t("globalLabel")}
        onSaved={loadGlobalProxy}
      />
    </>
  );
}
