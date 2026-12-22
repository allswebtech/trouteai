"use client";

import { useCallback, useEffect, useState } from "react";
import type { ToolBatchStatusMap } from "@/shared/types/cliBatchStatus";

export interface UseToolBatchStatusesResult {
  statuses: ToolBatchStatusMap | null;
  loading: boolean;
  error: string | null;
  /**
   * True when the server refused the check because the page was not opened on the computer
   * TRouteAI runs on (403 LOCAL_ONLY): nothing is known about the tools, which is not the same
   * as "not installed".
   */
  localOnly: boolean;
  refetch: () => void;
}

export function useToolBatchStatuses(): UseToolBatchStatusesResult {
  const [statuses, setStatuses] = useState<ToolBatchStatusMap | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [localOnly, setLocalOnly] = useState<boolean>(false);

  const fetchStatuses = useCallback(async (forceRefresh = false) => {
    setLoading(true);
    setError(null);
    try {
      const url = `/api/cli-tools/all-statuses${forceRefresh ? "?refresh=true" : ""}`;
      const res = await fetch(url);
      if (!res.ok) {
        const text = await res.text().catch(() => String(res.status));
        // The access gate answers { error: { code: "LOCAL_ONLY", message } }.
        let code: unknown = null;
        try {
          const body = JSON.parse(text) as { code?: unknown; error?: { code?: unknown } };
          code = body?.error?.code ?? body?.code ?? null;
        } catch {
          code = null;
        }
        setLocalOnly(res.status === 403 && code === "LOCAL_ONLY");
        setError(`HTTP ${res.status}: ${text.slice(0, 200)}`);
        setStatuses(null);
        return;
      }
      const data = (await res.json()) as ToolBatchStatusMap;
      setLocalOnly(false);
      setStatuses(data);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      setStatuses(null);
    } finally {
      setLoading(false);
    }
  }, []);

  const refetch = useCallback(() => {
    void fetchStatuses(true);
  }, [fetchStatuses]);

  useEffect(() => {
    void (async () => {
      await fetchStatuses();
    })();

    function handleFocus() {
      void fetchStatuses();
    }

    window.addEventListener("focus", handleFocus);
    return () => {
      window.removeEventListener("focus", handleFocus);
    };
  }, [fetchStatuses]);

  return { statuses, loading, error, localOnly, refetch };
}
