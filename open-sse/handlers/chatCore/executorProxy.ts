/**
 * chatCore upstream-proxy executor resolver (Quality Gate v2 / Fase 9 — chatCore god-file
 * decomposition).
 *
 * Extracted from handleChatCore: resolves the executor for a provider honoring the configured
 * upstream proxy mode. `native` / disabled → the provider's own executor; `cliproxyapi` → the
 * CLIProxyAPI passthrough executor; `fallback` → a wrapper that tries the native executor first
 * and retries via CLIProxyAPI on configured failure codes (default 5xx + 429 + network) or on a
 * thrown error.
 */

import { assertRuntimeProviderAvailable } from "@/shared/constants/providerRetirement";

import { getExecutor } from "../../executors/index.ts";
import { isCliproxyapiDeepModeEnabled } from "../../executors/cliproxyapi.ts";
import { getCachedSettings } from "@/lib/db/readCache";
import { assertMicrosoftDesignerWebProviderAvailable } from "@/shared/constants/designerWebRetirement";
import { assertCommonChatGptWebProviderAvailable } from "@/shared/constants/chatgptWebRetirement";
import { getUpstreamProxyConfigCached } from "./comboContextCache.ts";
import { wrapExecutorWithCliproxyapiModelMapping } from "./cliproxyModelMapping.ts";
import {
  resolveDedicatedCliproxyapiApiKey,
  wrapExecutorWithCliproxyapiCredentials,
} from "./cliproxyapiCredentials.ts";

type LoggerLike =
  | {
      info?: (...args: unknown[]) => void;
      error?: (...args: unknown[]) => void;
      warn?: (...args: unknown[]) => void;
    }
  | null
  | undefined;

const DEFAULT_FALLBACK_CODES = [429, 500, 502, 503, 504];

/** Trusted request-local validation may inspect the fully resolved executor, never a client flag. */
export function createExecutorResolver(
  log: LoggerLike,
  credentials: { providerSpecificData?: Record<string, unknown> },
  validationFence?: (
    executor: Awaited<ReturnType<typeof resolveExecutorWithProxy>>
  ) => Awaited<ReturnType<typeof resolveExecutorWithProxy>>
) {
  return async (provider: string) => {
    const executor = await resolveExecutorWithProxy(
      provider,
      log,
      credentials?.providerSpecificData ?? null
    );
    return validationFence ? validationFence(executor) : executor;
  };
}

function parseFallbackCodes(raw: unknown): number[] | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const parsed = raw
    .split(",")
    .map((s) => Number.parseInt(s.trim(), 10))
    .filter((n) => !Number.isNaN(n));
  return parsed.length > 0 ? parsed : null;
}

/**
 * Reads the CLIProxyAPI-related settings shared by both the direct
 * `mode: "cliproxyapi"` passthrough leg and the `mode: "fallback"` retry leg:
 * the custom fallback status codes and the dedicated credential.
 * Falls back to defaults and the environment key on any read failure.
 */
async function loadCliproxyapiSettings(): Promise<{
  fallbackCodes: number[];
  dedicatedApiKey: string | null;
}> {
  try {
    const allSettings = await getCachedSettings();
    return {
      fallbackCodes: parseFallbackCodes(allSettings.cliproxyapi_fallback_codes) ?? [
        ...DEFAULT_FALLBACK_CODES,
      ],
      dedicatedApiKey: resolveDedicatedCliproxyapiApiKey(allSettings),
    };
  } catch {
    return {
      fallbackCodes: [...DEFAULT_FALLBACK_CODES],
      dedicatedApiKey: resolveDedicatedCliproxyapiApiKey(null),
    };
  }
}

/**
 * Resolve the CLIProxyAPI passthrough executor with its model-mapping +
 * dedicated-credential wrappers applied. Used by the direct `cliproxyapi` leg
 * and the CLIProxyAPI branch of `fallback`.
 */
async function resolveCliproxyapiExecutor(
  cliproxyapiModelMapping: Record<string, unknown> | null,
  dedicatedApiKey: string | null
) {
  return wrapExecutorWithCliproxyapiCredentials(
    wrapExecutorWithCliproxyapiModelMapping(
      await getExecutor("cliproxyapi"),
      cliproxyapiModelMapping
    ),
    dedicatedApiKey
  );
}

export async function resolveExecutorWithProxy(
  prov: string,
  log?: LoggerLike,
  providerSpecificData?: Record<string, unknown> | null
) {
  assertMicrosoftDesignerWebProviderAvailable(prov);
  assertRuntimeProviderAvailable(prov);
  assertCommonChatGptWebProviderAvailable(prov);

  // Per-connection routing override: the resolved connection can opt itself
  // into the CLIProxyAPI passthrough executor via providerSpecificData.cliproxyapiMode
  // === "claude-native" (UI toggle). This takes precedence over the provider-level
  // upstream_proxy_config mode — one connection can deep-route while the provider's
  // default (and its other connections) stay native. Backward-compatible: connections
  // without the flag fall through to the existing per-provider behaviour untouched.
  if (isCliproxyapiDeepModeEnabled(providerSpecificData)) {
    log?.info?.(
      "UPSTREAM_PROXY",
      `${prov} routed through CLIProxyAPI (per-connection claude-native override)`
    );
    const [cfg, { dedicatedApiKey }] = await Promise.all([
      getUpstreamProxyConfigCached(prov),
      loadCliproxyapiSettings(),
    ]);
    return resolveCliproxyapiExecutor(cfg.cliproxyapiModelMapping, dedicatedApiKey);
  }

  const cfg = await getUpstreamProxyConfigCached(prov);
  if (!cfg.enabled || cfg.mode === "native") return getExecutor(prov);

  if (cfg.mode === "cliproxyapi") {
    log?.info?.("UPSTREAM_PROXY", `${prov} routed through CLIProxyAPI (passthrough)`);
    const { dedicatedApiKey } = await loadCliproxyapiSettings();
    return resolveCliproxyapiExecutor(cfg.cliproxyapiModelMapping, dedicatedApiKey);
  }

  // mode === "fallback": try native first, retry via CLIProxyAPI on specific failures.
  const nativeExec = await getExecutor(prov);
  const { fallbackCodes, dedicatedApiKey } = await loadCliproxyapiSettings();

  // The model mapping applies only to the CLIProxyAPI retry leg (proxyExec) —
  // the native leg must keep seeing the original, unmapped model.
  const proxyExec = await resolveCliproxyapiExecutor(cfg.cliproxyapiModelMapping, dedicatedApiKey);
  const backendLabel = "CLIProxyAPI";
  const isRetryableStatus = (s: number) => fallbackCodes.includes(s) || s === 0;

  const wrapper = Object.create(nativeExec);
  wrapper.execute = async (input: {
    model: string;
    body: unknown;
    stream: boolean;
    credentials: unknown;
    signal?: AbortSignal | null;
    log?: unknown;
    upstreamExtraHeaders?: Record<string, string> | null;
  }) => {
    let result;
    try {
      result = await nativeExec.execute(input);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      log?.info?.(
        "UPSTREAM_PROXY",
        `${prov} native error (${errMsg}), retrying via ${backendLabel}`
      );
      try {
        return await proxyExec.execute(input);
      } catch (proxyErr) {
        const proxyMsg = proxyErr instanceof Error ? proxyErr.message : String(proxyErr);
        log?.error?.("UPSTREAM_PROXY", `${prov} ${backendLabel} fallback also failed: ${proxyMsg}`);
        throw proxyErr;
      }
    }

    if (!isRetryableStatus(result.response.status)) {
      return result;
    }
    log?.info?.(
      "UPSTREAM_PROXY",
      `${prov} native failed (${result.response.status}), retrying via ${backendLabel}`
    );
    // The native response is dropped from here on: release its socket now, not at GC.
    await result.response.body?.cancel().catch(() => {});
    try {
      return await proxyExec.execute(input);
    } catch (proxyErr) {
      const proxyMsg = proxyErr instanceof Error ? proxyErr.message : String(proxyErr);
      log?.error?.("UPSTREAM_PROXY", `${prov} ${backendLabel} fallback also failed: ${proxyMsg}`);
      throw proxyErr;
    }
  };
  return wrapper;
}
