/**
 * Rate Limit Manager — Adaptive rate limiting using Bottleneck
 *
 * Creates per-provider+connection limiters that auto-learn rate limits
 * from API response headers (x-ratelimit-*, retry-after, anthropic-ratelimit-*).
 *
 * Default: ENABLED for API key providers (safety net), DISABLED for OAuth.
 * Can be toggled per provider connection via dashboard.
 */

import Bottleneck from "bottleneck";
import { parseRetryAfterFromBody } from "./accountFallback.ts";
import { getAntigravityQuotaFamily } from "./antigravityQuotaFamily.ts";
import { getProviderCategory } from "../config/providerRegistry.ts";
import { getCodexRateLimitKey } from "../executors/codex.ts";
import { awaitProviderDefaultSlot, setProviderQuotaOverrides } from "./providerDefaultRateLimit.ts";
import {
  DEFAULT_RESILIENCE_SETTINGS,
  resolveResilienceSettings,
  type RequestQueueSettings,
} from "../../src/lib/resilience/settings";
import {
  STANDARD_HEADERS,
  ANTHROPIC_HEADERS,
  parseResetTime,
  toPlainHeaders,
} from "./rateLimitManager/headers";
import { checkQueueAdmission } from "./rateLimitManager/admission";
import {
  awaitTokenBudget,
  clearTokenBudget,
  isTokenBudgetActive,
  type TokenBudget,
} from "./rateLimitManager/tokenBudget";
import { setIdleAwareInterval } from "@/lib/idleState";

interface LearnedLimitEntry {
  provider: string;
  connectionId: string;
  lastUpdated: number;
  limit?: number;
  remaining?: number;
  minTime?: number;
}

interface LimiterUpdateSettings {
  maxConcurrent?: number | null;
  minTime: number;
  reservoir?: number | null;
  reservoirRefreshAmount?: number | null;
  reservoirRefreshInterval?: number | null;
}

type JsonRecord = Record<string, unknown>;

function toRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function toNumber(value: unknown, fallback = 0): number {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim().length > 0
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(parsed) ? parsed : fallback;
}

function isNodeTestRunnerChild(): boolean {
  return typeof process.env.NODE_TEST_CONTEXT === "string";
}

function logRateLimit(...args: unknown[]): void {
  if (!isNodeTestRunnerChild()) console.log(...args);
}

function warnRateLimit(...args: unknown[]): void {
  if (!isNodeTestRunnerChild()) console.warn(...args);
}

function errorRateLimit(...args: unknown[]): void {
  if (!isNodeTestRunnerChild()) console.error(...args);
}

// Store limiters keyed by "provider:connectionId" (and optionally ":model")
const limiters = new Map<string, Bottleneck>();

// Per-limiter-key token budget (TPM/TPD), resolved from a connection's
// rateLimitOverrides when its limiter is first created. Enforced alongside the
// Bottleneck request-count reservoir by withRateLimit() → awaitTokenBudget().
// Only populated for keys whose connection sets tpm>0 and/or tpd>0.
const limiterTokenBudgets = new Map<string, TokenBudget>();

// Store connections that have rate limit protection enabled
const enabledConnections = new Set<string>();

// Store per-connection rate limit overrides (RPM, TPM, TPD, minTime, maxConcurrent)
// Populated from provider_connections.rateLimitOverrides on startup and refresh.
const connectionRateLimitOverrides = new Map<string, Record<string, number>>();

// Store learned limits for persistence (debounced)
const learnedLimits: Record<string, LearnedLimitEntry> = {};
const MAX_LEARNED_LIMITS = 200;
const INACTIVE_LIMITER_MS = 10 * 60 * 1000;
const limiterLastUsed = new Map<string, number>();
let persistTimer: ReturnType<typeof setTimeout> | null = null;
const pendingAsyncOperations = new Set<Promise<unknown>>();
const PERSIST_DEBOUNCE_MS = 60_000; // Debounce persistence to every 60s max

// Track initialization
let initialized = false;

let currentRequestQueueSettings: RequestQueueSettings = DEFAULT_RESILIENCE_SETTINGS.requestQueue;

// Watchdog: detect Bottleneck limiters that are wedged (queue has work, but no
// jobs are dispatched). When the reservoir/refresh state desyncs from reality,
// this catches it and force-resets so traffic isn't stuck forever.
const lastDispatchAt = new Map<string, number>();
let watchdogInterval: (() => void) | null = null;
const WATCHDOG_INTERVAL_MS = 30_000;
// Threshold has to exceed any *legitimate* gap between dispatches:
//  - default reservoirRefreshInterval is 60s
//  - adaptive minTime can climb to ~60s for 1-RPM providers (see updateFromHeaders)
// 120s gives a 2× margin against both, while still catching the actual wedge
// case we observed (queue stalled for 3+ minutes with no progress).
const WEDGE_THRESHOLD_MS = 120_000;

/**
 * Env-var override for the auto-enable safety net. Highest priority — wins
 * over the persisted dashboard setting. Use to disable in an incident without
 * needing dashboard access.
 *   RATE_LIMIT_AUTO_ENABLE=false  → never auto-enable
 *   RATE_LIMIT_AUTO_ENABLE=true   → force on regardless of dashboard
 *   (unset)                        → use dashboard setting
 */
function isAutoEnableActive(settings: RequestQueueSettings): boolean {
  const env = process.env.RATE_LIMIT_AUTO_ENABLE?.trim().toLowerCase();
  if (env === "false" || env === "0" || env === "off") return false;
  if (env === "true" || env === "1" || env === "on") return true;
  return settings.autoEnableApiKeyProviders;
}

// Sentinels for "no rate limit" / effectively infinite capacity. The reservoir
// value uses Number.MAX_SAFE_INTEGER so the bucket can never realistically be
// exhausted; maxConcurrent uses a smaller-but-still-vast ceiling since
// Bottleneck tracks concurrent jobs in memory and an unbounded number would
// risk internal counter overflow under sustained pressure.
const EFFECTIVELY_INFINITE = Number.MAX_SAFE_INTEGER;
const EFFECTIVELY_INFINITE_CONCURRENCY = 1000;

// Resolve an RPM override. 0 or missing means "infinite" (no rate cap).
function resolveRpm(override: number | undefined | null): number {
  return typeof override === "number" && override > 0 ? override : EFFECTIVELY_INFINITE;
}

// Resolve a minTime override. 0 or missing means "no minimum gap".
function resolveMinTime(override: number | undefined | null): number {
  return typeof override === "number" && override > 0 ? override : 0;
}

// Resolve a maxConcurrent override. 0 or missing means "effectively infinite".
function resolveMaxConcurrent(override: number | undefined | null): number {
  return typeof override === "number" && override > 0 ? override : EFFECTIVELY_INFINITE_CONCURRENCY;
}

function buildLimiterDefaults() {
  // 0 or missing values mean "infinite" / no rate limit applies. This treats
  // the global request-queue settings the same way per-connection overrides
  // are interpreted (see resolveRpm / resolveMinTime / resolveMaxConcurrent).
  return {
    maxConcurrent: resolveMaxConcurrent(currentRequestQueueSettings.concurrentRequests),
    minTime: resolveMinTime(currentRequestQueueSettings.minTimeBetweenRequestsMs),
    reservoir: resolveRpm(currentRequestQueueSettings.requestsPerMinute),
    reservoirRefreshAmount: resolveRpm(currentRequestQueueSettings.requestsPerMinute),
    reservoirRefreshInterval: 60 * 1000,
  };
}

function hasPositiveOverride(value: unknown): boolean {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).some((v) => typeof v === "number" && v > 0)
  );
}

// Defaults plus this connection's maxConcurrent/minTime/rpm overrides (0 = none).
function resolveLimiterSettings(connectionId) {
  const defaults = buildLimiterDefaults();
  const overrides = connectionRateLimitOverrides.get(connectionId);
  if (overrides) {
    // Without the > 0 guard an rpm of 0 would set reservoir=0 and block forever.
    if (typeof overrides.maxConcurrent === "number" && overrides.maxConcurrent > 0) {
      defaults.maxConcurrent = overrides.maxConcurrent;
    }
    if (typeof overrides.minTime === "number" && overrides.minTime > 0) {
      defaults.minTime = overrides.minTime;
    }
    if (typeof overrides.rpm === "number" && overrides.rpm > 0) {
      defaults.reservoir = overrides.rpm;
      defaults.reservoirRefreshAmount = overrides.rpm;
      defaults.reservoirRefreshInterval = 60 * 1000;
    }
  }
  return defaults;
}

// One pending cooldown-restore timer per limiter key.
const cooldownTimers = new Map<string, ReturnType<typeof setTimeout>>();
// Pauses up to this long are waited out instead of failing fast.
const SHORT_COOLDOWN_WAIT_MS = 10_000;

function maxQueueWaitMs(): number {
  const configured = Number(currentRequestQueueSettings?.maxWaitMs);
  return Number.isFinite(configured) && configured > 0 ? configured : SHORT_COOLDOWN_WAIT_MS;
}

function sleepUnlessAborted(ms: number, signal: AbortSignal | null | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("The operation was aborted"));
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("The operation was aborted"));
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

// When each limiter's cooldown ends (epoch ms). A request for a limiter that is cooling
// down fails at once instead of waiting in a paused queue (the caller then tries another
// account). Waiting there hung a combo for ~150 s until the watchdog reset the queue.
const cooldownUntil = new Map<string, number>();

// Node runs a timer longer than this after 1 ms, which would end a long pause at once.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

// Pause a limiter for retryAfterMs, then restore its configured reservoir cadence.
function applyCooldown(key: string, limiter: Bottleneck, connectionId, requestedMs: number) {
  const retryAfterMs = Math.min(requestedMs, MAX_TIMER_DELAY_MS);
  // Pause with no refresh cadence, so only the restore timer below ends the cooldown.
  limiter.updateSettings({
    reservoir: 0,
    reservoirRefreshAmount: null,
    reservoirRefreshInterval: null,
  });
  const previous = cooldownTimers.get(key);
  if (previous) clearTimeout(previous);
  cooldownUntil.set(key, Date.now() + retryAfterMs);
  const timer = setTimeout(() => {
    if (cooldownTimers.get(key) === timer) cooldownTimers.delete(key);
    cooldownUntil.delete(key);
    if (limiters.get(key) !== limiter) return; // evicted or replaced
    const current = resolveLimiterSettings(connectionId);
    limiter.updateSettings({
      reservoir: current.reservoir,
      reservoirRefreshAmount: current.reservoirRefreshAmount,
      reservoirRefreshInterval: current.reservoirRefreshInterval,
    });
  }, retryAfterMs);
  timer.unref?.();
  cooldownTimers.set(key, timer);
}

/**
 * When the first account of a provider that is paused after a 429 is free again (epoch ms), or
 * null when none is paused. The answer to a client must not promise a shorter wait than this.
 */
export function getAccountPauseEndMs(provider: string): number | null {
  const now = Date.now();
  let soonest: number | null = null;
  for (const [key, until] of cooldownUntil) {
    if (!key.startsWith(`${provider}:`) || until <= now) continue;
    if (soonest === null || until < soonest) soonest = until;
  }
  return soonest;
}

function updateAllLimiterSettings() {
  const defaults = buildLimiterDefaults();
  for (const limiter of limiters.values()) {
    limiter.updateSettings(defaults);
  }
}

function reconcileEnabledConnections(
  connectionsRaw: unknown[],
  requestQueueSettings: RequestQueueSettings
) {
  const nextEnabledConnections = new Set<string>();
  let explicitCount = 0;
  let autoCount = 0;

  for (const connRaw of connectionsRaw) {
    const conn = toRecord(connRaw);
    const connectionId = typeof conn.id === "string" ? conn.id : "";
    const provider = typeof conn.provider === "string" ? conn.provider : "";
    const isActive = conn.isActive === true;
    // Saved positive overrides imply protection (older rows may lack the flag).
    // An explicit OFF from the dashboard wins; overrides only switch protection on
    // for rows where the flag was never stored.
    const flag = conn.rateLimitProtection;
    const rateLimitProtection =
      flag === true ||
      flag === 1 ||
      ((flag === undefined || flag === null) && hasPositiveOverride(conn.rateLimitOverrides));
    if (!connectionId || !provider) continue;

    if (rateLimitProtection) {
      nextEnabledConnections.add(connectionId);
      explicitCount++;
      continue;
    }

    if (
      isAutoEnableActive(requestQueueSettings) &&
      getProviderCategory(provider) === "apikey" &&
      isActive
    ) {
      nextEnabledConnections.add(connectionId);
      autoCount++;

      // Route through getLimiter so the `queued`/`executing` listeners and
      // lastDispatchAt heartbeat are wired up — otherwise the watchdog sees
      // `stalledMs = now - 0` and falsely flags healthy idle limiters as wedged.
      getLimiter(provider, connectionId);
    }
  }

  for (const connectionId of Array.from(enabledConnections)) {
    if (!nextEnabledConnections.has(connectionId)) {
      disableRateLimitProtection(connectionId);
    }
  }

  for (const connectionId of nextEnabledConnections) {
    enabledConnections.add(connectionId);
  }

  return {
    explicitCount,
    autoCount,
  };
}

function watchdogTick() {
  const now = Date.now();
  // Clean up idle limiters that haven't been used recently
  for (const [key, limiter] of Array.from(limiters)) {
    const lastUsed = limiterLastUsed.get(key) ?? 0;
    if (now - lastUsed > INACTIVE_LIMITER_MS) {
      const counts = limiter.counts();
      if (counts.QUEUED === 0 && counts.RUNNING === 0 && counts.EXECUTING === 0) {
        limiters.delete(key);
        lastDispatchAt.delete(key);
        limiterLastUsed.delete(key);
        logRateLimit(
          `🧹 [RATE-LIMIT] Evicting idle limiter: ${key} (inactive for ${Math.round((now - lastUsed) / 1000)}s)`
        );
        trackAsyncOperation(limiter.disconnect());
      }
    }
  }
  for (const [key, limiter] of Array.from(limiters)) {
    const counts = limiter.counts();
    if (counts.QUEUED === 0) continue;
    if (counts.RUNNING > 0 || counts.EXECUTING > 0) continue;
    const lastDispatch = lastDispatchAt.get(key);
    // No heartbeat yet → seed it and skip this tick. Prevents false wedge
    // detection on a brand-new limiter or one created outside getLimiter.
    if (lastDispatch === undefined) {
      lastDispatchAt.set(key, now);
      continue;
    }
    const stalledMs = now - lastDispatch;
    if (stalledMs < WEDGE_THRESHOLD_MS) continue;

    warnRateLimit(
      `🚨 [RATE-LIMIT] WEDGED: ${key} queued=${counts.QUEUED} running=0 executing=0 stalled=${stalledMs}ms — force-resetting`
    );
    // Live incident (log id 1784465227489-a2cbc0): disconnect() releases the
    // heartbeat timer but does NOT reject the QUEUED jobs already sitting on
    // this instance — withRateLimit's `limiter.schedule()` for those callers
    // then just hangs forever (nothing will ever dequeue them; getLimiter()
    // only hands out a FRESH instance to future callers), leaving the
    // dispatch orphaned until the outer ~300s per-target timeout eventually
    // aborts it. Real clients routinely give up (and retry) well before that
    // — this specific incident's client aborted at ~60s having never reached
    // the provider at all (queued=2 running=0 executing=0 the entire time).
    //
    // stop({ dropWaitingJobs: true }) rejects exactly the RECEIVED/QUEUED/
    // RUNNING jobs on THIS instance immediately (Bottleneck's own contract —
    // see node_modules/bottleneck/bottleneck.d.ts StopOptions) so those
    // withRateLimit() callers reject right away instead of hanging, letting
    // combo's fallback/cooldown-wait engage within seconds instead of minutes.
    // This is safe against the previously-documented "spurious 502 bursts"
    // concern: the wedge condition checked above already requires
    // RUNNING === 0 && EXECUTING === 0, so no job that's actually progressing
    // can be caught by this — only ones already confirmed stuck. The instance
    // is deleted from `limiters` synchronously (above) before this call, so
    // no future getLimiter() call can ever hand out this now-stopped instance
    // — the "permanently rejects future .schedule()" behavior stop() has is
    // therefore moot; nothing will call .schedule() on it again.
    evictWedgeLimiter(key, limiter);
  }
}

let shutdownHandlersRegistered = false;

export function startRateLimitWatchdog(): void {
  if (watchdogInterval) return;
  // Pauses while the server is idle and no job is queued: nothing can wedge then.
  watchdogInterval = setIdleAwareInterval(
    "rate-limit-watchdog",
    watchdogTick,
    WATCHDOG_INTERVAL_MS,
    {
      canPause: () =>
        Array.from(limiters.values()).every((limiter) => limiter.counts().QUEUED === 0),
    }
  );
  // Register SIGTERM/SIGINT shutdown handlers once, lazily, on first watchdog start.
  // Registering here (rather than at module load) avoids interfering with test runner
  // subprocess IPC teardown — the test suite does not call startRateLimitWatchdog().
  if (!shutdownHandlersRegistered) {
    shutdownHandlersRegistered = true;
    process.once("SIGTERM", shutdownLimiters);
    process.once("SIGINT", shutdownLimiters);
  }
}

export function stopRateLimitWatchdog(): void {
  if (!watchdogInterval) return;
  watchdogInterval();
  watchdogInterval = null;
}

function evictWedgeLimiter(key: string, limiter: Bottleneck): void {
  if (limiters.get(key) !== limiter) return;
  limiters.delete(key);
  lastDispatchAt.delete(key);
  limiterLastUsed.delete(key);
  trackAsyncOperation(limiter.disconnect());
  trackAsyncOperation(
    limiter.stop({ dropWaitingJobs: true, dropErrorMessage: "rate-limit-watchdog-wedge-reset" })
  );
}

/**
 * Gracefully stop all limiters for process shutdown.
 * ONLY call this from SIGTERM/SIGINT handlers — not during runtime resets.
 * Calling .stop() during runtime (e.g. on 429 or connection disable) permanently
 * rejects future .schedule() calls, causing 502 bursts. This function is the
 * sole legitimate use of limiter.stop() in this module.
 */
function shutdownLimiters(): void {
  for (const limiter of limiters.values()) {
    limiter.stop({ dropWaitingJobs: false });
  }
  limiters.clear();
  lastDispatchAt.clear();
  limiterLastUsed.clear();
}

// Only register shutdown handlers when there are active limiters to shut down.
// Guard with once() so repeated registrations (e.g. test resets) don't stack.
// Note: these are registered lazily in startRateLimitWatchdog() to avoid
// interfering with test runner subprocess IPC teardown.

function trackAsyncOperation<T>(promise: Promise<T>): Promise<T> {
  pendingAsyncOperations.add(promise);
  // Do not use a fire-and-forget `.finally()` here: it creates a derived
  // Promise that mirrors rejections from `promise`. When the caller intentionally
  // tracks a background cleanup without awaiting it, that derived Promise can be
  // reported as an unhandled rejection during Node's test-runner IPC teardown.
  void promise.then(
    () => {
      pendingAsyncOperations.delete(promise);
    },
    () => {
      pendingAsyncOperations.delete(promise);
    }
  );
  return promise;
}

/**
 * Initialize rate limit protection from persisted connection settings.
 * Called once on app startup.
 */
export async function initializeRateLimits() {
  if (initialized) return;
  initialized = true;

  try {
    const { getCachedProviderConnections, getSettings } = await import("@/lib/localDb");
    const [connections, settings] = await Promise.all([
      getCachedProviderConnections(),
      getSettings(),
    ]);
    const resilience = resolveResilienceSettings(settings);
    currentRequestQueueSettings = { ...resilience.requestQueue };
    // Operator overrides for header-less providers' static RPM
    // budget + concurrency cap (nvidia today). No-op for every provider without
    // an entry in either providerQuotaOverrides or PROVIDER_DEFAULT_RATE_LIMITS.
    setProviderQuotaOverrides(resilience.providerQuotaOverrides);
    const { explicitCount, autoCount } = reconcileEnabledConnections(
      connections as unknown[],
      currentRequestQueueSettings
    );
    updateAllLimiterSettings();

    // Load per-connection rate limit overrides
    connectionRateLimitOverrides.clear();
    for (const conn of connections as Array<Record<string, unknown>>) {
      const overrides = conn.rateLimitOverrides;
      if (overrides && typeof overrides === "object" && !Array.isArray(overrides)) {
        connectionRateLimitOverrides.set(String(conn.id), overrides as Record<string, number>);
      }
    }

    if (explicitCount > 0 || autoCount > 0) {
      logRateLimit(
        `🛡️ [RATE-LIMIT] Loaded ${explicitCount} explicit + ${autoCount} auto-enabled protection(s)`
      );
    }

    // Load persisted learned limits
    await loadPersistedLimits();

    // Watchdog runs unconditionally — cheap, only fires when something is
    // actually wedged.
    startRateLimitWatchdog();
  } catch (err) {
    errorRateLimit("[RATE-LIMIT] Failed to load settings:", err.message);
  }
}

export async function applyRequestQueueSettings(nextSettings: RequestQueueSettings) {
  currentRequestQueueSettings = { ...nextSettings };
  const { getCachedProviderConnections } = await import("@/lib/localDb");
  const connections = await getCachedProviderConnections();
  reconcileEnabledConnections(connections as unknown[], currentRequestQueueSettings);
  updateAllLimiterSettings();
}

/**
 * Get or create a limiter for a given provider+connection combination
 */
export function enableRateLimitProtection(connectionId) {
  enabledConnections.add(connectionId);
}

/**
 * Disable rate limit protection for a connection
 */
export function disableRateLimitProtection(connectionId) {
  enabledConnections.delete(connectionId);
  // Evict limiters for this connection from the cache. Do NOT call limiter.stop() —
  // it permanently rejects future .schedule() calls with "This limiter has been stopped",
  // and in-flight requests holding a reference to the old instance would fail with 502.
  // Call disconnect() (not stop()) to release Bottleneck's internal heartbeat timer
  // without permanently poisoning the instance for any remaining in-flight jobs.
  // Eviction-only would leak the heartbeat timer until GC; disconnect() releases it
  // synchronously so the runtime memory footprint stays flat under heavy connection churn.
  // .stop() is reserved exclusively for SIGTERM/SIGINT shutdown (see shutdownLimiters).
  for (const [key, limiter] of Array.from(limiters)) {
    if (key.includes(connectionId)) {
      limiters.delete(key);
      lastDispatchAt.delete(key);
      limiterLastUsed.delete(key);
      trackAsyncOperation(limiter.disconnect());
    }
  }
}

/**
 * Check if rate limit protection is enabled for a connection
 */
export function isRateLimitEnabled(connectionId) {
  return enabledConnections.has(connectionId);
}

/**
 * Refresh per-connection rate limit overrides.
 *
 * Called after a PATCH update to `rateLimitOverrides` on a provider connection.
 * Updates the in-memory map and evicts existing Bottleneck limiters for the
 * connection so the next request gets a fresh limiter with the new settings.
 *
 * @param {string} connectionId
 * @param {Record<string, number> | null} overrides - New overrides (null/undefined clears)
 */
export function refreshConnectionRateLimits(connectionId, overrides) {
  if (overrides === null || overrides === undefined) {
    connectionRateLimitOverrides.delete(connectionId);
  } else {
    connectionRateLimitOverrides.set(connectionId, overrides);
  }
  // Evict limiters referencing this connection so they get recreated on next
  // use. Also drop the cached token budget for each key so getLimiter() will
  // re-resolve tpm/tpd from the new overrides (and the running token windows
  // are cleared, since the cap itself just changed).
  for (const [key, limiter] of Array.from(limiters)) {
    if (key.includes(connectionId)) {
      limiters.delete(key);
      lastDispatchAt.delete(key);
      limiterLastUsed.delete(key);
      clearTokenBudget(key);
      limiterTokenBudgets.delete(key);
      trackAsyncOperation(limiter.disconnect());
    }
  }
}

/**
 * Get or create a limiter for a given provider+connection combination
 */
function getLimiterKey(provider, connectionId, model = null) {
  if (provider === "codex" && model) {
    return `${provider}:${getCodexRateLimitKey(connectionId, model)}`;
  }
  if ((provider === "antigravity" || provider === "agy") && model) {
    const family = getAntigravityQuotaFamily(model);
    const scope = family === "other" ? model : family;
    return `${provider}:${connectionId}:${scope}`;
  }
  // Gemini AI Studio and GitHub Copilot have per-model quotas — use model-scoped
  // limiter keys so a 429 on one model doesn't pause requests for other models.
  if ((provider === "gemini" || provider === "github") && model) {
    return `${provider}:${connectionId}:${model}`;
  }
  return `${provider}:${connectionId}`;
}

// Bottleneck 2.19.5 stops the reservoir refresh timer on every updateSettings() and never starts
// it again (_startHeartbeat clears the interval but keeps its handle), so a reservoir lowered by a
// response or restored after a 429 pause was never refilled. Start the timer again after each
// update; Bottleneck starts it only when the new settings still ask for a refresh. A new refresh
// interval (a reset time from the headers, the end of a 429 pause) counts from now.
function keepReservoirRefresh(key: string, limiter: Bottleneck): void {
  type LocalStore = {
    heartbeat?: ReturnType<typeof setInterval> | null;
    _lastReservoirRefresh?: number;
    _startHeartbeat?: () => void;
  };
  const store = (limiter as unknown as { _store?: LocalStore })._store;
  if (!store || typeof store._startHeartbeat !== "function") return;
  const update = limiter.updateSettings.bind(limiter);
  limiter.updateSettings = (options) => {
    const result = update(options);
    void Promise.resolve(result).then(
      () => {
        if (limiters.get(key) !== limiter) return; // evicted: its disconnect() ends the timer
        clearInterval(store.heartbeat ?? undefined);
        store.heartbeat = null;
        if (options?.reservoirRefreshInterval) store._lastReservoirRefresh = Date.now();
        store._startHeartbeat?.();
      },
      () => {}
    );
    return result;
  };
}

function getLimiter(provider, connectionId, model = null) {
  const key = getLimiterKey(provider, connectionId, model);

  if (!limiters.has(key)) {
    const defaults = resolveLimiterSettings(connectionId);
    const overrides = connectionRateLimitOverrides.get(connectionId);
    // Drop any budget left from older overrides; re-added below if still set.
    limiterTokenBudgets.delete(key);
    if (overrides) {
      // TPM/TPD: Bottleneck's reservoir is request-count, not token-count, so a
      // token budget is tracked separately (rateLimitManager/tokenBudget.ts) and
      // enforced in withRateLimit() before dispatch. 0/missing = no token cap.
      const tpm = typeof overrides.tpm === "number" && overrides.tpm > 0 ? overrides.tpm : 0;
      const tpd = typeof overrides.tpd === "number" && overrides.tpd > 0 ? overrides.tpd : 0;
      if (tpm > 0 || tpd > 0) limiterTokenBudgets.set(key, { tpm, tpd });
    }
    const limiter = new Bottleneck({
      ...defaults,
      id: key,
    });
    keepReservoirRefresh(key, limiter);
    // Heartbeat: timestamp every dispatch so the watchdog can tell a healthy
    // queue (just dispatched a job) from a wedged one (queue has work but
    // nothing has been dispatched in a while).
    limiter.on("executing", () => {
      lastDispatchAt.set(key, Date.now());
    });

    limiters.set(key, limiter);
    lastDispatchAt.set(key, Date.now());
    limiterLastUsed.set(key, Date.now());
  }

  limiterLastUsed.set(key, Date.now());
  return limiters.get(key);
}

/**
 * Acquire a rate limit slot before making a request.
 * If rate limiting is disabled for this connection, returns immediately.
 *
 * @param {string} provider - Provider ID
 * @param {string} connectionId - Connection ID
 * @param {string} model - Model name (optional, for per-model limits)
 * @param {Function} fn - The async function to execute (e.g., executor.execute)
 * @param {AbortSignal} signal - Optional abort signal to cancel waiting
 * @returns {Promise<unknown>} Result of fn()
 */
async function getQueueHealthSnapshot(key: string, limiter: Bottleneck) {
  const counts = limiter.counts();
  let reservoirRemaining: number | null = null;
  try {
    reservoirRemaining = await limiter.currentReservoir();
  } catch {
    // Snapshot logging must never affect request handling.
  }
  const lastDispatch = lastDispatchAt.get(key);
  return {
    queued: counts.QUEUED,
    running: counts.RUNNING,
    executing: counts.EXECUTING,
    reservoirRemaining,
    lastDispatchAgeMs: lastDispatch ? Date.now() - lastDispatch : null,
  };
}

export async function withRateLimit(
  provider,
  connectionId,
  model,
  fn,
  signal = null,
  retryAfterWedge = true,
  tokenEstimate = 0
) {
  if (!enabledConnections.has(connectionId)) {
    return fn();
  }

  if (signal?.aborted) {
    const reason = signal.reason;
    if (reason instanceof Error) throw reason;
    const err = new Error(typeof reason === "string" ? reason : "The operation was aborted");
    err.name = "AbortError";
    throw err;
  }

  // Proactive sliding-window fallback for header-less providers with a declared cap.
  // No-op unless PROVIDER_DEFAULT_RATE_LIMITS has an entry for `provider`.
  await awaitProviderDefaultSlot(
    provider,
    connectionId,
    signal,
    currentRequestQueueSettings.maxWaitMs
  );

  // A connection that just answered 429 with a retry time is paused until then. A short
  // pause is waited out here (a single-account setup keeps working as before); a long one
  // fails fast (RATE_LIMIT_COOLDOWN) so the caller moves on to another account right away
  // instead of sitting in the paused queue until the watchdog resets it.
  {
    const key = getLimiterKey(provider, connectionId, model);
    let until = cooldownUntil.get(key);
    const shortWaitMs = Math.min(SHORT_COOLDOWN_WAIT_MS, maxQueueWaitMs());
    if (until && until > Date.now() && until - Date.now() <= shortWaitMs) {
      await sleepUnlessAborted(until - Date.now(), signal);
      until = cooldownUntil.get(key);
    }
    if (until && until > Date.now()) {
      const waitMs = until - Date.now();
      const cooldownErr = new Error(
        `Request not sent: ${model ? `${provider}/${model}` : provider} on this account is ` +
          `cooling down after a 429 for another ${Math.ceil(waitMs / 1000)}s.`
      ) as Error & { code?: string; retryAfterMs?: number };
      cooldownErr.code = "RATE_LIMIT_COOLDOWN";
      cooldownErr.retryAfterMs = waitMs;
      throw cooldownErr;
    }
  }

  const limiter = getLimiter(provider, connectionId, model);
  const maxWaitMs = currentRequestQueueSettings.maxWaitMs;
  // maxWaitMs bounds the wait in the queue only. Bottleneck's `expiration` would also end a job
  // that is already running (a long answer), so the bound is a timer of our own that stops
  // when the job starts; a job given up in the queue is never sent afterwards.
  let started = false;
  let givenUp = false;
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  const waitBound =
    maxWaitMs && maxWaitMs > 0
      ? new Promise<never>((_, reject) => {
          waitTimer = setTimeout(() => {
            if (started) return;
            givenUp = true;
            reject(new Error(`This job timed out after ${maxWaitMs} ms.`));
          }, maxWaitMs);
          waitTimer.unref?.();
        })
      : null;
  // Keep a rejection of the bound from being reported as unhandled once the job has finished.
  waitBound?.catch(() => {});
  const job = () => {
    if (givenUp) return Promise.reject(new Error("rate-limit-queue-wait-given-up"));
    started = true;
    if (waitTimer) clearTimeout(waitTimer);
    return fn();
  };
  const queued = (p: Promise<unknown>) => (waitBound ? Promise.race([p, waitBound]) : p);

  // Opt-in admission cap — fast-reject before Bottleneck's
  // schedule() (and before any downstream compression/prompt work runs) when
  // the queue is already at/over maxQueueDepth. Default 0 = disabled.
  const admissionErr = checkQueueAdmission(
    limiter.counts().QUEUED,
    currentRequestQueueSettings.maxQueueDepth,
    model ? `${provider}/${model}` : provider
  );
  if (admissionErr) {
    logRateLimit(
      `🚧 [RATE-LIMIT] ${getLimiterKey(provider, connectionId, model)} — queue full, rejecting fast (maxQueueDepth=${currentRequestQueueSettings.maxQueueDepth})`
    );
    throw admissionErr;
  }

  // Token budget (TPM/TPD): enforce the per-connection token cap alongside the
  // request-count reservoir. We reserve an estimate of the PROMPT tokens up
  // front (the real total is only known once the response finishes). Waits —
  // like the request limiter — rather than erroring; honors maxWaitMs + abort.
  const budgetKey = getLimiterKey(provider, connectionId, model);
  const tokenBudget = limiterTokenBudgets.get(budgetKey);
  if (isTokenBudgetActive(tokenBudget)) {
    await awaitTokenBudget(budgetKey, tokenEstimate, tokenBudget as TokenBudget, {
      maxWaitMs: currentRequestQueueSettings.maxWaitMs,
      signal,
    });
  }

  try {
    if (signal) {
      let abortListener: (() => void) | undefined;
      const abortPromise = new Promise<never>((_, reject) => {
        const onAbort = () => {
          const reason = signal.reason;
          // Preserve native Error reasons (including AbortController's
          // read-only DOMException) instead of mutating or wrapping them.
          if (reason instanceof Error) {
            reject(reason);
            return;
          }
          const err = new Error(typeof reason === "string" ? reason : "The operation was aborted");
          err.name = "AbortError";
          if (reason !== undefined) {
            (err as Error & { cause?: unknown }).cause = reason;
          }
          reject(err);
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        abortListener = onAbort;
        signal.addEventListener("abort", abortListener, { once: true });
      });

      try {
        return await Promise.race([queued(limiter.schedule(job)), abortPromise]);
      } finally {
        if (abortListener) {
          signal.removeEventListener("abort", abortListener);
        }
      }
    } else {
      return await queued(limiter.schedule(job));
    }
  } catch (err) {
    // Bottleneck's raw `This job timed out after <maxWaitMs> ms.` is
    // indistinguishable from an upstream gateway timeout, so it leaks into 502
    // bodies / call-log `last_error` and gets misdiagnosed as a provider outage.
    // Rewrite it into a clear, TRouteAI-owned error (knob named,
    // upstream disclaimed, original kept as `cause`, `code` for classification).
    // If the limiter is idle with capacity after the expiry, the scheduler is wedged.
    // Reset it and retry this never-dispatched function once on a fresh limiter.
    if (err?.message?.includes("This job timed out")) {
      const key = getLimiterKey(provider, connectionId, model);
      const queueState = await getQueueHealthSnapshot(key, limiter);
      logRateLimit(
        `⏰ [RATE-LIMIT] ${key} — job expired after ${Math.ceil((maxWaitMs || 0) / 1000)}s in queue, dropping`
      );
      const limiterIsWedged =
        retryAfterWedge &&
        queueState.running === 0 &&
        queueState.executing === 0 &&
        typeof queueState.reservoirRemaining === "number" &&
        queueState.reservoirRemaining > 0 &&
        typeof queueState.lastDispatchAgeMs === "number" &&
        queueState.lastDispatchAgeMs >= Math.max(1, maxWaitMs || 0);
      if (limiterIsWedged) {
        logRateLimit(`🔄 [RATE-LIMIT] ${key} — recovering idle limiter after queue expiry`);
        evictWedgeLimiter(key, limiter);
        return withRateLimit(provider, connectionId, model, fn, signal, false);
      }
      const retryAfterSec = Math.min(55, Math.max(1, Math.ceil((maxWaitMs || 0) / 1000)));
      const queueErr = new Error(
        `The gateway is busy: the request waited ${Math.ceil((maxWaitMs || 0) / 1000)} s in the ` +
          `local request queue of ${model ? `${provider}/${model}` : provider} on this account and ` +
          `was not sent (Settings → Resilience, request queue); try again in ${retryAfterSec} seconds`,
        { cause: err }
      ) as Error & { code?: string; retryAfterMs?: number };
      queueErr.code = "RATE_LIMIT_QUEUE_TIMEOUT";
      queueErr.retryAfterMs = retryAfterSec * 1000;
      throw queueErr;
    }
    // The watchdog's stop({ dropWaitingJobs: true }) wedge-recovery (above) rejects
    // queued jobs with this exact message. Rewrite it the same way as the timeout
    // case — a clear, TRouteAI-owned, classifiable error — so combo's transient-error
    // handling (which already treats a 502 as retryable) falls back to the next target
    // immediately instead of surfacing Bottleneck's internal wording.
    if (err?.message === "rate-limit-watchdog-wedge-reset") {
      const wedgeErr = new Error(
        `Request dropped: the local rate-limit queue for ${model ? `${provider}/${model}` : provider} ` +
          `was detected as wedged (stalled with nothing executing) and force-reset. This is TRouteAI's ` +
          `own queue recovering, not an upstream error.`,
        { cause: err }
      ) as Error & { code?: string };
      wedgeErr.code = "RATE_LIMIT_QUEUE_WEDGED";
      throw wedgeErr;
    }
    throw err;
  }
}

/**
 * Update rate limiter based on API response headers.
 * Called after every successful or failed response from a provider.
 *
 * @param {string} provider - Provider ID
 * @param {string} connectionId - Connection ID
 * @param {Headers} headers - Response headers
 * @param {number} status - HTTP status code
 * @param {string} model - Model name
 */
export function updateFromHeaders(provider, connectionId, headers, status, model = null) {
  if (!enabledConnections.has(connectionId)) return;
  if (!headers) return;

  const plainHeaders = toPlainHeaders(headers);
  const limiter = getLimiter(provider, connectionId, model);
  const headerMap =
    provider === "claude" || provider === "anthropic" ? ANTHROPIC_HEADERS : STANDARD_HEADERS;

  // Get header values (handle both Headers object and plain object)
  const getHeader = (name: string) => {
    return plainHeaders[name.toLowerCase()] || null;
  };

  const limit = parseInt(getHeader(headerMap.limit));
  const remaining = parseInt(getHeader(headerMap.remaining));
  const resetStr = getHeader(headerMap.reset);
  const retryAfterStr = getHeader(headerMap.retryAfter);
  const overLimit = getHeader(STANDARD_HEADERS.overLimit);

  // A per-model usage window (Claude "weekly opus") refuses only that model: the account
  // keeps serving the others, so it is not paused here (quotaCache + a model lock handle it).
  const claim = getHeader("anthropic-ratelimit-unified-representative-claim") || "";
  if (status === 429 && /^seven_day_(?!oauth|overage)/.test(claim)) return;

  // Handle 429 — rate limited
  if (status === 429) {
    // No retry hint = a short burst limit: pause briefly. A guessed 60 s pause blocked a
    // healthy account for a minute now that a paused account fails fast (cooldownUntil).
    const retryAfterMs = parseResetTime(retryAfterStr) || 5000;
    const counts = limiter.counts();
    const limiterKey = getLimiterKey(provider, connectionId, model);
    logRateLimit(
      `🚫 [RATE-LIMIT] ${provider}:${connectionId.slice(0, 8)} — 429 received, pausing for ${Math.ceil(retryAfterMs / 1000)}s, dropping ${counts.QUEUED} queued request(s)`
    );

    // Evict the poisoned instance so a clean Bottleneck is used going forward,
    // then rebuild it and APPLY the retry-after as a reservoir cooldown so the
    // pause we just logged actually takes effect. Previously the limiter was
    // only deleted, so the very next request built a fresh, un-paused limiter
    // and immediately hammered the provider again straight into another 429.
    // Call disconnect() (not stop()) to release Bottleneck's internal heartbeat
    // timer without permanently poisoning the instance for in-flight jobs.
    // Without disconnect() here, every 429 leaks a heartbeat timer until GC
    // reclaims the abandoned Bottleneck; under sustained quota pressure that is
    // a real leak.
    limiters.delete(limiterKey);
    lastDispatchAt.delete(limiterKey);
    limiterLastUsed.delete(limiterKey);
    trackAsyncOperation(limiter.disconnect());

    // Rebuild and pause: reservoir=0 blocks dispatch now; it refills after
    // retryAfterMs. Mirrors updateFromResponseBody's cooldown pattern.
    const cooled = getLimiter(provider, connectionId, model);
    applyCooldown(limiterKey, cooled, connectionId, retryAfterMs);
    return;
  }

  // Handle "over limit" soft warning (Fireworks)
  if (overLimit === "yes") {
    logRateLimit(
      `⚠️ [RATE-LIMIT] ${provider}:${connectionId.slice(0, 8)} — near capacity, slowing down`
    );
    limiter.updateSettings({
      minTime: 200, // Add 200ms between requests
    });
    return;
  }

  // Normal response — update limiter from headers
  if (!isNaN(limit) && limit > 0) {
    const resetMs = parseResetTime(resetStr) || 60000;

    // Calculate optimal minTime from RPM limit
    const minTime = Math.max(0, Math.floor(60000 / limit) - 10); // Small buffer

    const updates: LimiterUpdateSettings = { minTime };

    // If remaining is low (< 10% of limit), set reservoir to throttle immediately
    if (!isNaN(remaining)) {
      if (remaining < limit * 0.1) {
        updates.reservoir = remaining;
        updates.reservoirRefreshAmount = limit;
        updates.reservoirRefreshInterval = resetMs;
        logRateLimit(
          `⚠️ [RATE-LIMIT] ${provider}:${connectionId.slice(0, 8)} — ${remaining}/${limit} remaining, throttling`
        );
      } else if (remaining > limit * 0.5) {
        // Plenty of headroom — relax the limiter
        updates.minTime = 0;
        updates.reservoir = null;
        updates.reservoirRefreshAmount = null;
        updates.reservoirRefreshInterval = null;
      }
    }

    limiter.updateSettings(updates);

    // Persist learned limits (debounced)
    recordLearnedLimit(
      provider,
      connectionId,
      { limit, remaining, minTime: updates.minTime },
      model
    );
  }
}

/**
 * Get current rate limit status for a provider+connection (for dashboard display)
 */
export function getRateLimitStatus(provider, connectionId) {
  // Sum the base key and model-scoped keys (`${base}:${scope}`).
  const base = `${provider}:${connectionId}`;
  const enabled = enabledConnections.has(connectionId);
  let found = false;
  let queued = 0;
  let running = 0;
  let executing = 0;
  let done = 0;
  for (const [key, limiter] of limiters) {
    if (key !== base && !key.startsWith(base + ":")) continue;
    found = true;
    const counts = limiter.counts();
    queued += counts.QUEUED || 0;
    running += counts.RUNNING || 0;
    executing += counts.EXECUTING || 0;
    done += counts.DONE || 0;
  }

  if (!found) {
    return { enabled, active: false, queued: 0, running: 0 };
  }
  return { enabled, active: true, queued, running, executing, done };
}

/**
 * Get all active limiters status (for dashboard overview)
 */
export function getAllRateLimitStatus() {
  const result: Record<string, { queued: number; running: number; executing: number }> = {};
  for (const [key, limiter] of limiters) {
    const counts = limiter.counts();
    result[key] = {
      queued: counts.QUEUED || 0,
      running: counts.RUNNING || 0,
      executing: counts.EXECUTING || 0,
    };
  }
  return result;
}

/**
 * Get all learned limits (for dashboard display).
 */
export function getLearnedLimits() {
  return { ...learnedLimits };
}

// ─── Persistence ────────────────────────────────────────────────────────────

async function persistLearnedLimitsNow() {
  try {
    const { updateSettings } = await import("@/lib/db/settings");
    await updateSettings({ learnedRateLimits: JSON.stringify(learnedLimits) });
    logRateLimit(
      `💾 [RATE-LIMIT] Persisted learned limits for ${Object.keys(learnedLimits).length} provider(s)`
    );
  } catch (err) {
    errorRateLimit("[RATE-LIMIT] Failed to persist learned limits:", err.message);
  }
}

/**
 * Record a learned limit for debounced persistence.
 */
function recordLearnedLimit(
  provider: string,
  connectionId: string,
  limits: Partial<Omit<LearnedLimitEntry, "provider" | "connectionId" | "lastUpdated">>,
  model: string | null = null
) {
  const key = getLimiterKey(provider, connectionId, model);
  learnedLimits[key] = {
    ...limits,
    provider,
    connectionId,
    lastUpdated: Date.now(),
  };

  // Debounce: save at most once per PERSIST_DEBOUNCE_MS
  if (!persistTimer) {
    persistTimer = setTimeout(async () => {
      persistTimer = null;
      await trackAsyncOperation(persistLearnedLimitsNow());
    }, PERSIST_DEBOUNCE_MS);
  }
}

export async function __flushLearnedLimitsForTests() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  await trackAsyncOperation(persistLearnedLimitsNow());
  if (pendingAsyncOperations.size > 0) {
    await Promise.allSettled(Array.from(pendingAsyncOperations));
  }
}

export async function __resetRateLimitManagerForTests() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }

  // Collect and await all disconnect() Promises so Bottleneck's internal
  // yieldLoop(0) calls settle before the next test starts. Not awaiting
  // these can cause the Node.js test runner IPC channel to receive a
  // corrupted message when the pending Promise fires during IPC serialization.
  const disconnectPromises: Promise<unknown>[] = [];
  for (const limiter of limiters.values()) {
    disconnectPromises.push(limiter.disconnect());
  }
  limiters.clear();
  for (const timer of cooldownTimers.values()) clearTimeout(timer);
  cooldownTimers.clear();
  cooldownUntil.clear();
  limiterTokenBudgets.clear();
  enabledConnections.clear();
  initialized = false;
  lastDispatchAt.clear();
  limiterLastUsed.clear();
  shutdownHandlersRegistered = false;

  for (const key of Object.keys(learnedLimits)) {
    delete learnedLimits[key];
  }

  if (pendingAsyncOperations.size > 0) {
    await Promise.allSettled(Array.from(pendingAsyncOperations));
  }
  if (disconnectPromises.length > 0) {
    await Promise.allSettled(disconnectPromises);
  }
}

export async function __getLimiterStateForTests(provider, connectionId, model = null) {
  const key = getLimiterKey(provider, connectionId, model);
  const limiter = limiters.get(key);
  if (!limiter) return null;

  const counts = limiter.counts();
  const reservoir = await limiter.currentReservoir();
  return {
    key,
    reservoir,
    queued: counts.QUEUED || 0,
    running: counts.RUNNING || 0,
    executing: counts.EXECUTING || 0,
    done: counts.DONE || 0,
  };
}

/**
 * Load persisted learned limits on startup.
 */
async function loadPersistedLimits() {
  try {
    const { getSettings } = await import("@/lib/db/settings");
    const settings = await getSettings();
    const raw = settings?.learnedRateLimits;
    if (typeof raw !== "string" || raw.trim().length === 0) return;

    const parsed = toRecord(JSON.parse(raw) as unknown);
    let count = 0;

    for (const [key, dataRaw] of Object.entries(parsed)) {
      const data = toRecord(dataRaw);
      const lastUpdated = toNumber(data.lastUpdated, 0);
      // Skip stale entries (older than 24h)
      if (lastUpdated > 0 && Date.now() - lastUpdated > 24 * 60 * 60 * 1000) continue;

      const connectionId = typeof data.connectionId === "string" ? data.connectionId : "";
      const provider = typeof data.provider === "string" ? data.provider : "";
      const limit = toNumber(data.limit, 0);
      const remaining = toNumber(data.remaining, 0);
      const minTime = toNumber(data.minTime, 0);

      learnedLimits[key] = {
        provider,
        connectionId,
        lastUpdated,
        ...(limit > 0 ? { limit } : {}),
        ...(remaining >= 0 ? { remaining } : {}),
        ...(minTime >= 0 ? { minTime } : {}),
      };

      // Apply to limiter if it exists and has rate limit enabled
      if (connectionId && enabledConnections.has(connectionId)) {
        const limiter = limiters.get(key);
        if (limiter && limit > 0) {
          const inferredMinTime = minTime || Math.max(0, Math.floor(60000 / limit) - 10);
          limiter.updateSettings({ minTime: inferredMinTime });
          count++;
        }
      }
    }

    if (count > 0) {
      logRateLimit(`📥 [RATE-LIMIT] Restored ${count} learned rate limit(s) from persistence`);
    }
  } catch (err) {
    errorRateLimit("[RATE-LIMIT] Failed to load persisted limits:", err.message);
  }
}

/** End the 429 cooldowns of one connection (the account was reset by hand). */
export function clearRateLimitCooldowns(connectionId: string): void {
  for (const [key, timer] of [...cooldownTimers.entries()]) {
    if (!key.includes(`:${connectionId}`)) continue;
    clearTimeout(timer);
    cooldownTimers.delete(key);
    cooldownUntil.delete(key);
    const limiter = limiters.get(key);
    if (limiter) {
      const current = resolveLimiterSettings(connectionId);
      limiter.updateSettings({
        reservoir: current.reservoir,
        reservoirRefreshAmount: current.reservoirRefreshAmount,
        reservoirRefreshInterval: current.reservoirRefreshInterval,
      });
    }
  }
}

/**
 * Update rate limiter based on API response body (JSON error responses).
 * Providers embed retry info in JSON payloads in different formats.
 * Should be called alongside updateFromHeaders for 4xx/5xx responses.
 *
 * @param {string} provider - Provider ID
 * @param {string} connectionId - Connection ID
 * @param {string|object} responseBody - Response body (string or parsed JSON)
 * @param {number} status - HTTP status code
 * @param {string} model - Model name (for per-model lockouts)
 */
export function updateFromResponseBody(provider, connectionId, responseBody, status, model = null) {
  if (!enabledConnections.has(connectionId)) return;

  const { retryAfterMs, reason } = parseRetryAfterFromBody(responseBody);

  if (retryAfterMs && retryAfterMs > 0) {
    const limiter = getLimiter(provider, connectionId, model);
    logRateLimit(
      `🚫 [RATE-LIMIT] ${provider}:${connectionId.slice(0, 8)} — body-parsed retry: ${Math.ceil(retryAfterMs / 1000)}s (${reason})`
    );

    applyCooldown(
      getLimiterKey(provider, connectionId, model),
      limiter,
      connectionId,
      retryAfterMs
    );
  }
}
