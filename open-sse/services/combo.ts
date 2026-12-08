/**
 * Shared combo (model combo) handling with fallback support
 * Supports: priority, weighted, round-robin, random, least-used, cost-optimized,
 * reset-aware, reset-window, strict-random, auto, fill-first, p2c, lkgp,
 * context-optimized, context-relay, and fusion strategies
 */

import {
  checkFallbackError,
  classifyLockoutReason,
  decayModelFailureCount,
  formatRetryAfter,
  getAllModelLockouts,
  getModelLockoutInfo,
  getRuntimeProviderProfile,
  hasPerModelQuota,
  isModelLocked,
  recordModelLockoutFailure,
  recordProviderFailure,
  selectLockoutCooldownMs,
} from "./accountFallback.ts";
import {
  buildErrorBody,
  errorResponse,
  unavailableResponse,
  errorResponseWithComboDiagnostics,
} from "../utils/error.ts";
import type { ComboDiagnostics } from "../utils/error.ts";
import { withTRouteAIRoutingHeaders } from "@/domain/trouteaiResponseMeta";
import { runAsAnswerFallback } from "./answerFallbackContext.ts";
import {
  COMBO_FAILURE_THRESHOLD,
  clearComboFailureTracking,
  recordComboFailure,
} from "./combo/failureTracker.ts";
import { buildNoUpstreamResponseDiagnostics, buildRecoveryHint } from "./combo/pinRecovery.ts";
import { buildTargetTimeoutRunner } from "./combo/targetTimeoutRunner.ts";
import { recordComboRequest, getComboMetrics } from "./comboMetrics.ts";
import {
  resolveComboConfig,
  getDefaultComboConfig,
  resolveComboQueueDepth,
  isComboCooldownWaitEligible,
  resolveConcurrencyCeiling,
} from "./comboConfig.ts";
import {
  maybeGenerateHandoff,
  maybeGenerateUniversalHandoff,
  injectUniversalHandoffBody,
  SKIP_UNIVERSAL_HANDOFF_FLAG,
  type MessageLike,
} from "./contextHandoff.ts";
import {
  recordSessionModelUsage,
  getLastSessionModel,
  getHandoff,
} from "../../src/lib/db/contextHandoffs.ts";
import { getHiddenModelsByProvider } from "@/models";
import { resolveModelLockoutSettings } from "../../src/lib/resilience/modelLockoutSettings";
import { fetchCodexQuota } from "./codexQuotaFetcher.ts";
import { evaluateQuotaCutoff, getQuotaFetcher, type QuotaInfo } from "./quotaPreflight.ts";
import * as semaphore from "./rateLimitSemaphore.ts";
import { getCircuitBreaker } from "../../src/shared/utils/circuitBreaker";
import { parseModel } from "./model.ts";
import { createComboContext } from "./combo/context.ts";
import { phaseComboSetup } from "./combo/comboSetup.ts";
import { checkCredentialGate, logCredentialSkip } from "./credentialGate.ts";
import { emit } from "../../src/lib/events/eventBus";
import { notifyWebhookEvent } from "../../src/lib/webhookDispatcher";
import { type ProviderCandidate } from "./autoCombo/scoring.ts";
import { getSessionConnection } from "./sessionManager.ts";
import {
  applySessionStickiness,
  normalizeStickinessMessages,
  recordStickyBinding,
  clearStickyBinding,
  peekStickyConnectionId,
  resolveDisableSessionStickiness,
  deriveMessageHash,
} from "./combo/sessionStickiness.ts";
import { makeConnectionConcurrencyResolver, lookupPositiveCap } from "./combo/concurrencyCaps.ts";
import { acquireQuotaShareConcurrencySlot } from "./combo/quotaShareConcurrency.ts";
import {
  growWhileWaiting,
  shrinkAfterRateLimit,
  slotLimit,
  slotsNow,
} from "./combo/adaptiveSlots.ts";
import {
  busyResponse,
  estimateRetryAfterSeconds,
  noteSlotOwner,
  parseRequestPriority,
  recordSlotHold,
  type SlotGrant,
  type WaitClient,
  waitForSlot,
  waitingCount,
} from "./combo/fairQueue.ts";
import {
  LARGE_REQUEST_TOKENS,
  noteLargeStart,
  rankStartCandidates,
  readLimitedConnectionIds,
  recordSlotUse,
} from "./combo/leastBusy.ts";
import { jsonLength } from "../utils/jsonSize.ts";
import { isClaudeRequestScopedError } from "./errorClassifier.ts";
import {
  learnFromRateRefusal,
  maskAccount,
  noteStart,
  paceWaitMs,
  retryAtFromAnswer,
  seconds,
  shortLockEndsAt,
  targetUsableAt,
  waitUnlessLeft,
  withoutResetNote,
} from "./combo/roundRobinWaits.ts";
import {
  isResponsesRequest,
  noteResponseId,
  previousResponseKey,
  responseKey,
} from "./combo/responseAffinity.ts";
import { orderTargetsByEvalScores } from "./evalRouting.ts";
import {
  applyPromptCacheAffinity,
  expandPromptCacheAffinityTargets,
  expandPromptCacheAffinityTargetsFromConnections,
} from "./combo/promptCacheAffinity.ts";
import type { CompressionMode } from "./compression/types.ts";
import {
  getCachedProviderConnectionById,
  getCachedProviderConnections,
} from "../../src/lib/db/readCache";
import {
  getRemainingCooldownMs,
  isProviderInCooldown,
  recordProviderCooldown,
  recordProviderSuccess,
} from "./providerCooldownTracker.ts";
import {
  newComboSkipTally,
  noFreeAccountMessage,
  noteCoolingSkip,
  noteOtherSkip,
} from "./combo/skipTally.ts";
import {
  resolveResilienceSettings,
  type ResilienceSettings,
} from "../../src/lib/resilience/settings";
import { resolveReasoningBufferedMaxTokens, toPositiveInteger } from "./reasoningTokenBuffer.ts";
import { RESET_WINDOW_NAMES } from "./combo/types.ts";
import type {
  ComboLike,
  ComboRetryAfter,
  ComboErrorBody,
  SingleModelTarget,
  HandleComboChatOptions,
  HandleRoundRobinOptions,
  ResolvedComboTarget,
  AutoProviderCandidate,
  HistoricalLatencyStatsEntry,
} from "./combo/types.ts";

import {
  MAX_RR_COUNTERS,
  rrCounters,
  rrStickyTargets,
  getStickyRoundRobinStartIndex,
  recordStickyRoundRobinSuccess,
  recordStickyWeightedSuccess,
  resolveComboStickyRoundRobinLimit,
} from "./combo/rrState.ts";
import {
  comboStepHoldsReasoning,
  validateResponseQuality,
  releaseQualityClone,
  releaseRejectedQualityResponse,
  toRetryAfterDisplayValue,
} from "./combo/validateQuality.ts";
import {
  resolveComboCooldownWaitDecision,
  ResolveComboCooldownDecisionResult,
} from "./combo/comboCooldownRetry.ts";
import {
  computeClosestRetryAfter,
  waitForCooldownAwareRetry,
} from "../../src/sse/services/cooldownAwareRetry.ts";
import { dispatchChaosFromCombo } from "./autoCombo/chaosEngine.ts";
import {
  TRANSIENT_FOR_SEMAPHORE,
  isHighLoadAnswer,
  MAX_FALLBACK_WAIT_MS,
  MAX_GLOBAL_ATTEMPTS,
  isAllAccountsRateLimitedResponse,
  clampComboDepth,
  shouldSkipForPredictedTtft,
  shouldRecordProviderBreakerFailure,
  isComboRequestScopedFailure as isScopedFailure,
  isRequestScopedUpstreamFailure,
  isInputBoundRequestFailure,
  shouldSkipConnDisable,
  resolveDelayMs,
  comboModelNotFoundResponse,
  isStreamReadinessFailureErrorBody,
  isTokenLimitBreachErrorBody,
  toRecordedTarget,
  getExhaustedTargetSkipReason,
  quotaRemainingPercentFromQuota,
  getConnectionStatusQuotaCutoffReason,
  isContextOverflow400,
  isParamValidation400,
  isModelScoped400,
} from "./combo/comboPredicates.ts";
import { isTooLongOnEveryAccount } from "../utils/contextOverflowError.ts";
export {
  getConnectionStatusQuotaCutoffReason,
  isContextOverflow400,
  isParamValidation400,
  isModelScoped400,
};
import { applyComboTargetExhaustion } from "./combo/targetExhaustion.ts";
import {
  pinIsDurablyUnhealthy,
  tryFusionDispatch,
  tryPinnedModelDispatch,
  tryPipelineDispatch,
  tryRuntimeUnitDispatch,
} from "./combo/dispatchPrelude.ts";
import { isRetryAfterEligibleStatus } from "./combo/unavailableRetryGate.ts";
import {
  comboFinalStatus,
  isUsageLimitAnswer,
  retryAfterFromRateLimitAnswer,
} from "./combo/finalStatus.ts";
import {
  expandProviderWildcardsInCombo,
  expandProviderWildcardsInCollection,
} from "./combo/providerWildcard.ts";
import { resolveShadowTargets, scheduleShadowRouting } from "./combo/shadowRouting.ts";
import { attemptCompatRejectedFallback } from "./combo/comboCompatFallback.ts";
import {
  computeCompatRejectedTargets,
  countVisionSkippedAhead,
  describeCapabilityFilterExhaustion,
  filterTargetsByRequestCompatibility,
  resolveComboRuntimeUnits,
  resolveComboTargets,
} from "./combo/comboStructure.ts";
import { getKnownContextOverflow } from "./combo/knownContextOverflow.ts";
import {
  QUOTA_SOFT_DEPRIORITIZE_FACTOR,
  setCandidateQuotaSoftPenalty,
  _unregisterExecutionCandidates,
  applyRequestTagRouting,
  scoreAutoTargets,
  expandAutoComboCandidatePool,
  deriveSpeedTelemetry,
} from "./combo/autoStrategy.ts";
import {
  resolveResetWindowConfig,
  calculateResetWindowAffinity,
  type ResetWindowConfig,
} from "./combo/quotaScoring.ts";
import { fetchResetAwareQuotaWithCache, preScreenTargets } from "./combo/quotaStrategies.ts";
import {
  buildAutoQuotaThresholds,
  resolveQuotaExhaustionCutoffForTarget,
} from "./combo/quotaExhaustionCutoff.ts";
import { expandTargetsByFingerprints } from "./combo/fingerprintExpansion.ts";
import {
  buildContextOverflowResponse,
  resolveComboTargetPipeline,
} from "./combo/targetResolution.ts";

export { RESET_WINDOW_NAMES, QUOTA_SOFT_DEPRIORITIZE_FACTOR, setCandidateQuotaSoftPenalty };
export { scoreAutoTargets, expandAutoComboCandidatePool };
export type { SingleModelTarget, ResolvedComboTarget };
export { validateResponseQuality };
export {
  clampComboDepth,
  shouldSkipForPredictedTtft,
  shouldRecordProviderBreakerFailure,
  isRequestScopedUpstreamFailure,
  shouldSkipConnDisable,
};
export { resolveShadowTargets, scheduleShadowRouting };
export { preScreenTargets };
export {
  resolveComboRuntimeUnits,
  resolveComboTargets,
  filterTargetsByRequestCompatibility,
  getKnownContextOverflow,
};
export {
  getComboFromData,
  getComboModelsFromData,
  resolveNestedComboModels,
  resolveNestedComboTargets,
  validateComboDAG,
} from "./combo/comboStructure.ts";

/**
 * Release a session-stickiness pin the moment its bound connection is
 * the one that just failed. applySessionStickiness() only re-checks health on
 * the NEXT turn (lazily) — without this, a terminal/quality-rejected
 * connection stays pinned until that lazy recheck fires, and a masked
 * daily-cap 200-body rejection never trips the lazy recheck's DB-backed
 * testStatus gate at all (the connection row itself isn't marked unhealthy).
 * Exported for the two failure branches in handleComboChat + handleRoundRobinCombo.
 * peekStickyConnectionId guards against clearing an unrelated pin when the
 * failing target isn't actually the currently sticky-bound connection.
 */
export function releaseStickyPinOnFailure(
  messageHash: string | null | undefined,
  failedConnectionId: string | null | undefined
): void {
  if (!messageHash || !failedConnectionId) return;
  if (peekStickyConnectionId(messageHash) !== failedConnectionId) return;
  clearStickyBinding(messageHash);
}

const DEFAULT_MODEL_P95_MS: Record<string, number> = {
  "grok-4-fast-non-reasoning": 1143,
  "grok-4-1-fast-non-reasoning": 1244,
  "gemini-2.5-flash": 1238,
  "kimi-k2.5": 1646,
  "gpt-4o-mini": 2764,
  "claude-sonnet-4.6": 4000,
  "claude-opus-4.6": 6000,
  "deepseek-chat": 2000,
};
const MIN_HISTORY_SAMPLES = 10;
const OUTPUT_TOKEN_RATIO = 0.4;
// The longest a turn of a known conversation waits for a slot of its own full account before it
// goes on to the other accounts: a slot frees within one first frame, and a move costs the
// conversation its prompt cache (a cold send on the other account). Bounded by the wait budget.
const PINNED_WAIT_MAX_MS = 30_000;
// The longest a turn of a known conversation waits for its own account to come back from a
// short rate limit (a 429, or the lock one left) before it goes on to the other accounts.
// Bounded by the wait budget; a longer reset moves the turn as before.
const PINNED_STAY_MAX_MS = 20_000;
// The wait budget of a round-robin request when its combo sets none: every wait inside the
// gateway (a slot, its own account, every account cooling) ends inside it, so a refusal of the
// gateway's own is still a real 429 before a streamed client's keep-alive stream opens (60 s).
const RR_WAIT_BUDGET_MS = 45_000;
// How often one request asks an account again after it refused for a rate: at most twice more,
// each wait twice the one before (or the answer's own Retry-After when that is longer). A request
// that waits must not hammer a throttled account: per request an account is asked at most
// 1 + RR_RATE_REASKS times, so a request causes at most (1 + RR_RATE_REASKS) x accounts calls.
const RR_RATE_REASKS = 2;
// The shortest wait before asking an account again after a rate limit, whatever its Retry-After
// says (0, negative or not a number included).
const RR_RATE_WAIT_FLOOR_MS = 1_000;
// The longest a failed answer pauses one account's slots in a round-robin combo. The account's
// own limit and reset time are kept on the account; a longer pause here outlived that reset and
// kept a usable account out of the rotation.
const SLOT_PAUSE_MAX_MS = 5_000;

/**
 * When the short lock of one account on one model ends (ms since the epoch), under whatever
 * provider id the gateway keeps it. A step of a compatible provider names the node by its prefix
 * while the lock is kept under the node id, so a look-up by the step's provider finds nothing.
 * Null when no short lock holds the account; a used-up quota is no short lock.
 */
function accountLockEndsAt(
  connectionId: string | null | undefined,
  rawModel: string | null | undefined
): number | null {
  if (!connectionId || !rawModel) return null;
  let end: number | null = null;
  for (const lock of getAllModelLockouts()) {
    if (lock.connectionId !== connectionId || lock.model !== rawModel) continue;
    if (!(lock.remainingMs > 0) || lock.reason === "quota_exhausted") continue;
    end = Math.max(end ?? 0, lock.until);
  }
  return end;
}

/**
 * A 429 that names a retry time later than the same-target retry delay (a used-up usage
 * window, an account paused until a reset) cannot succeed on that retry: move on to the
 * next target at once instead of waiting and asking the same account again.
 */
function retryAfterOutlastsRetry(result: Response, retryDelayMs: number): boolean {
  if (result?.status !== 429) return false;
  const raw = result.headers?.get?.("retry-after");
  if (!raw) return false;
  const seconds = Number(raw);
  const waitMs = Number.isFinite(seconds) ? seconds * 1000 : new Date(raw).getTime() - Date.now();
  return Number.isFinite(waitMs) && waitMs > retryDelayMs;
}

function calculateTargetContextAffinity(
  target: ResolvedComboTarget,
  sessionId: string | null | undefined
): number {
  const sessionConnectionId = getSessionConnection(sessionId || null);
  if (!sessionConnectionId) return 0.5;
  if (target.connectionId === sessionConnectionId) return 1;
  if (!target.connectionId) return 0.5;
  return 0.1;
}

function getBootstrapLatencyMs(modelId: string): number {
  const normalized = String(modelId || "").toLowerCase();
  return DEFAULT_MODEL_P95_MS[normalized] ?? 1500;
}

export async function buildAutoCandidates(
  targets: ResolvedComboTarget[],
  comboName: string,
  sessionId: string | null | undefined = null,
  resetWindowConfig: ResetWindowConfig = resolveResetWindowConfig(null),
  resilienceSettings: ResilienceSettings | null = null
): Promise<AutoProviderCandidate[]> {
  const hiddenModelsMap = getHiddenModelsByProvider();
  const metrics = getComboMetrics(comboName);
  // Opt-in hard quota cutoff (default OFF). When disabled, candidates are never
  // dropped for low quota here — the soft quota penalty + connection cooldown still
  // apply, so auto-routing behavior is unchanged.
  const quotaCutoffEnabled =
    (resilienceSettings ?? resolveResilienceSettings(null))?.quotaPreflight?.enabled === true;
  const { getPricingForModel } = await import("../../src/lib/localDb");
  const quotaPromises = new Map<string, Promise<unknown>>();
  let historicalLatencyStats: Record<string, HistoricalLatencyStatsEntry> = {};
  try {
    const { getModelLatencyStats } = await import("../../src/lib/usageDb");
    historicalLatencyStats = await getModelLatencyStats({
      windowHours: 24,
      minSamples: 3,
      maxRows: 10000,
    });
  } catch {
    // keep empty stats — auto-combo will use runtime + bootstrap signals
  }

  const uniqueProviders = Array.from(
    new Set(
      targets.map((target) => target.provider || parseModel(target.modelStr).provider || "unknown")
    )
  );
  const connectionPoolCounts = new Map<string, number>();
  const connectionsByProvider = new Map<string, Array<Record<string, unknown>>>();
  const connectionById = new Map<string, Record<string, unknown>>();
  await Promise.all(
    uniqueProviders.map(async (provider) => {
      try {
        const connections = (await getCachedProviderConnections({
          provider,
          isActive: true,
        })) as Array<Record<string, unknown>>;
        const active = Array.isArray(connections) ? connections : [];
        connectionPoolCounts.set(provider, active.length);
        connectionsByProvider.set(provider, active);
        for (const connection of active) {
          if (connection && typeof connection === "object" && typeof connection.id === "string") {
            connectionById.set(connection.id, connection as Record<string, unknown>);
          }
        }
      } catch {
        connectionPoolCounts.set(provider, 0);
        connectionsByProvider.set(provider, []);
      }
    })
  );

  const expandedTargets = expandPromptCacheAffinityTargetsFromConnections(
    targets,
    connectionsByProvider
  );

  // Expand fingerprint-based providers (mimocode, mcode, opencode) so each
  // fingerprint gets its own combo slot instead of being bundled into one connection.
  const fingerprintExpandedTargets = expandTargetsByFingerprints(
    expandedTargets,
    connectionById,
    (t) => {
      const parsed = parseModel(t.modelStr);
      return t.provider || parsed.provider || parsed.providerAlias || "unknown";
    }
  );

  const candidates = await Promise.all(
    fingerprintExpandedTargets.map(async (target) => {
      const modelStr = target.modelStr;
      const parsed = parseModel(modelStr);
      const provider = target.provider || parsed.provider || parsed.providerAlias || "unknown";
      const model = parsed.model || modelStr;
      const historicalKey = `${provider}/${model}`;
      const historicalModelMetric = historicalLatencyStats[historicalKey] || null;
      const historicalTotal = Number(historicalModelMetric?.totalRequests);
      const hasHistoricalSignal =
        Number.isFinite(historicalTotal) && historicalTotal >= MIN_HISTORY_SAMPLES;

      let costPer1MTokens = 1;
      try {
        const pricing = await getPricingForModel(provider, model);
        const inputPrice = Number(pricing?.input);
        const outputPrice = Number(pricing?.output);
        if (Number.isFinite(inputPrice) && inputPrice >= 0) {
          if (Number.isFinite(outputPrice) && outputPrice >= 0) {
            costPer1MTokens =
              inputPrice * (1 - OUTPUT_TOKEN_RATIO) + outputPrice * OUTPUT_TOKEN_RATIO;
          } else {
            costPer1MTokens = inputPrice;
          }
        }
      } catch {
        // keep default cost
      }

      const modelMetric = metrics?.byModel?.[modelStr] || null;
      const avgLatency = Number(modelMetric?.avgLatencyMs);
      const successRate = Number(modelMetric?.successRate);
      const historicalP95Latency = Number(historicalModelMetric?.p95LatencyMs);
      const historicalStdDev = Number(historicalModelMetric?.latencyStdDev);
      const historicalSuccessRate = Number(historicalModelMetric?.successRate); // 0..1

      const p95LatencyMs = hasHistoricalSignal
        ? Number.isFinite(historicalP95Latency) && historicalP95Latency > 0
          ? historicalP95Latency
          : getBootstrapLatencyMs(model)
        : Number.isFinite(avgLatency) && avgLatency > 0
          ? avgLatency
          : getBootstrapLatencyMs(model);

      const errorRate = hasHistoricalSignal
        ? Number.isFinite(historicalSuccessRate) &&
          historicalSuccessRate >= 0 &&
          historicalSuccessRate <= 1
          ? 1 - historicalSuccessRate
          : 0.05
        : Number.isFinite(successRate) && successRate >= 0 && successRate <= 100
          ? 1 - successRate / 100
          : 0.05;
      const latencyStdDev =
        hasHistoricalSignal && Number.isFinite(historicalStdDev) && historicalStdDev > 0
          ? Math.max(10, historicalStdDev)
          : Math.max(10, p95LatencyMs * 0.1);
      // Surface TTFT/E2E-latency/tokens-per-second onto the candidate so the
      // existing speed-ranking factor (speedRanking.ts/routerStrategy.ts) picks
      // up real telemetry instead of falling back to the pool median. Additive only —
      // no scoring weights change here.
      const speedTelemetry = hasHistoricalSignal
        ? deriveSpeedTelemetry(historicalModelMetric)
        : undefined;

      const breakerStateRaw = getCircuitBreaker(provider)?.getStatus?.()?.state;
      const circuitBreakerState: ProviderCandidate["circuitBreakerState"] =
        breakerStateRaw === "OPEN" || breakerStateRaw === "HALF_OPEN" ? breakerStateRaw : "CLOSED";
      const contextAffinity = calculateTargetContextAffinity(target, sessionId);
      let resetWindowAffinity = 0.5;
      let quotaRemaining = 100;
      let quotaCutoffBlocked = false;
      let quotaCutoffReason: string | undefined;
      const fetcher = getQuotaFetcher(provider);
      const connection = target.connectionId ? connectionById.get(target.connectionId) : undefined;
      // Gate the terminal-status cutoff behind the same opt-in as the quota-percent
      // cutoff: when quota cutoff is disabled, a connection in a terminal
      // testStatus must still fall through to normal connection-cooldown / model-lockout
      // handling instead of being hard-blocked here (which would surface a misleading
      // "below quota cutoff" 429 when every candidate is transiently unavailable).
      // The connection's terminal/transient status (credits_exhausted / rate_limited /
      // banned / expired / future-dated unavailable) is classified unconditionally.
      const connectionStatusReason = getConnectionStatusQuotaCutoffReason(connection);
      const statusCutoffReason = quotaCutoffEnabled ? connectionStatusReason : undefined;
      // When the HARD cutoff is OFF (default), a status-flagged connection is NOT
      // hard-blocked (that would surface a misleading "below quota cutoff" 429), but it
      // also must not score identically to a healthy provider. A no-fetcher exhausted
      // connection keeps quotaRemaining=100, so we tag a SOFT penalty applied at scoring
      // time (scoreAutoTargets → STATUS_SOFT_DEPRIORITIZE_FACTOR) instead.
      let statusPenalty = false;
      let statusPenaltyReason: string | undefined;
      if (statusCutoffReason) {
        quotaCutoffBlocked = true;
        quotaCutoffReason = statusCutoffReason;
        quotaRemaining = 0;
      } else if (connectionStatusReason) {
        statusPenalty = true;
        statusPenaltyReason = connectionStatusReason;
      }
      if (fetcher && target.connectionId) {
        const quotaKey = `${provider}:${target.connectionId}`;
        if (!quotaPromises.has(quotaKey)) {
          quotaPromises.set(
            quotaKey,
            fetchResetAwareQuotaWithCache({
              provider,
              connectionId: target.connectionId,
              connection,
              fetcher,
              config: resetWindowConfig,
              log: {},
              comboName,
            })
          );
        }
        const quota = await quotaPromises.get(quotaKey)!;
        resetWindowAffinity = calculateResetWindowAffinity(quota, resetWindowConfig);
        if (!quotaCutoffBlocked) {
          quotaRemaining = quotaRemainingPercentFromQuota(quota);
        }
        if (!quotaCutoffBlocked && quotaCutoffEnabled) {
          const cutoffDecision = evaluateQuotaCutoff(
            quota as QuotaInfo | null,
            buildAutoQuotaThresholds(provider, connection, resilienceSettings)
          );
          if (!cutoffDecision.proceed) {
            quotaCutoffBlocked = true;
            quotaCutoffReason = cutoffDecision.reason || "quota_exhausted";
          }
        }
      }

      return {
        stepId: target.stepId,
        executionKey: target.executionKey,
        modelStr,
        provider,
        model,
        quotaRemaining,
        quotaTotal: 100,
        circuitBreakerState,
        costPer1MTokens,
        p95LatencyMs,
        latencyStdDev,
        errorRate,
        ...speedTelemetry,
        accountTier: "standard" as const,
        quotaResetIntervalSecs: 86400,
        contextAffinity,
        resetWindowAffinity,
        quotaCutoffBlocked,
        quotaCutoffReason,
        statusPenalty,
        statusPenaltyReason,
        connectionPoolSize: connectionPoolCounts.get(provider) ?? 1,
        connectionId: target.connectionId ?? undefined,
      };
    })
  );

  // Filter out candidates whose model is hidden by the user in the dashboard
  return candidates.filter((c) => {
    const hiddenModels = hiddenModelsMap.get(c.provider);
    return !hiddenModels?.has(c.model);
  });
}

// Context-cache pin health gate — moved to combo/dispatchPrelude.ts alongside the
// pinned-model dispatch branch that consumes it. Re-exported so existing importers
// keep resolving from combo.ts.
export { pinIsDurablyUnhealthy };

/**
 * Handle combo chat with fallback.
 * @param {Object} options
 * @param {Object} options.body - Request body
 * @param {Object} options.combo - Full combo object { name, models, strategy, config }
 * @param {Function} options.handleSingleModel - Function: (body, modelStr) => Promise<Response>
 * @param {Function} [options.isModelAvailable] - Optional pre-check: (modelStr) => Promise<boolean>
 * @param {Object} options.log - Logger object
 * @returns {Promise<Response>}
 */
// Guard helpers: a 400 caused by context overflow or parameter validation
// is NOT body-specific — different combo targets have different context windows /
// output limits, so the request should fall through to the next target instead of
// being short-circuited. Exported as pure predicates so the guard is unit-testable.
/** @param {string} errorText */

/** @param {object} options */
export async function handleComboChat({
  body,
  combo,
  handleSingleModel,
  isModelAvailable,
  log,
  settings,
  allCombos,
  relayOptions,
  signal,
  apiKeyAllowedConnections = null,
  nesting = null,
  priority = null,
  conversationKey = null,
  clientKey = null,
}: HandleComboChatOptions): Promise<Response> {
  const comboCtx = createComboContext({ body, combo, settings, relayOptions, log });
  const {
    strategy,
    relayConfig,
    resilienceSettings,
    universalHandoffConfig,
    effectiveSessionId,
    pinnedModel,
    clientRequestedStream,
    config,
    comboTargetTimeoutMs,
    reasoningTokenBufferEnabled,
  } = phaseComboSetup(comboCtx);
  body = comboCtx.body;

  const handleSingleModelWithTimeout = buildTargetTimeoutRunner({
    handleSingleModel,
    comboTargetTimeoutMs,
    log,
  });

  // Dispatch prelude: context-cache pin → fusion → chaos → pipeline → nested
  // combo-ref execute mode → round-robin. Each branch either owns the request or
  // falls through to the target iteration loop below. Implementations live in
  // combo/dispatchPrelude.ts; only the chaos + round-robin hand-offs are short
  // enough to stay inline.
  if (pinnedModel) {
    const pinnedDispatch = await tryPinnedModelDispatch({
      body,
      combo,
      pinnedModel,
      allCombos,
      config,
      clientRequestedStream,
      handleSingleModelWithTimeout,
      log,
    });
    if (pinnedDispatch) return pinnedDispatch;
  }

  const cfg = config as Record<string, unknown>;
  const fusionDispatch = await tryFusionDispatch({
    body,
    combo,
    cfg,
    config,
    strategy,
    allCombos,
    nesting,
    handleSingleModel,
    handleSingleModelWithTimeout,
    isModelAvailable,
    log,
    settings,
    relayOptions,
    signal,
    apiKeyAllowedConnections,
    priority,
    runCombo: handleComboChat,
  });
  if (fusionDispatch) return fusionDispatch;

  // Chaos mode (parallel multi-model dispatch): detection + dispatch live in
  // chaosEngine.ts (dispatchChaosFromCombo), returning null when not chaos-enabled.
  const chaosDispatch = dispatchChaosFromCombo({
    cfg,
    comboModels: combo.models || [],
    comboName: combo.name,
    body,
    handleSingleModel: handleSingleModelWithTimeout,
    log,
  });
  if (chaosDispatch) return chaosDispatch;

  const pipelineDispatch = await tryPipelineDispatch({
    body,
    combo,
    config,
    strategy,
    handleSingleModelWithTimeout,
    log,
  });
  if (pipelineDispatch) return pipelineDispatch;

  const runtimeUnitDispatch = await tryRuntimeUnitDispatch({
    body,
    combo,
    config,
    strategy,
    allCombos,
    nesting,
    handleSingleModel,
    handleSingleModelWithTimeout,
    isModelAvailable,
    log,
    settings,
    relayOptions,
    signal,
    apiKeyAllowedConnections,
    priority,
    runCombo: handleComboChat,
  });
  if (runtimeUnitDispatch) return runtimeUnitDispatch;

  // Route to round-robin handler if strategy matches
  if (strategy === "round-robin") {
    return handleRoundRobinCombo({
      body,
      combo,
      handleSingleModel: handleSingleModelWithTimeout,
      isModelAvailable,
      log,
      settings,
      allCombos,
      signal,
      priority,
      conversationKey,
      clientKey,
    });
  }

  const maxRetries = config.maxRetries ?? 1;
  const retryDelayMs = resolveDelayMs(config.retryDelayMs, 2000);
  const fallbackDelayMs = resolveDelayMs(config.fallbackDelayMs, 0);
  const maxSetRetries = config.maxSetRetries ?? 0;
  const setRetryDelayMs = resolveDelayMs(config.setRetryDelayMs, 2000);

  const targetResolution = await resolveComboTargetPipeline({
    body,
    combo,
    strategy,
    config,
    settings,
    allCombos,
    relayOptions,
    signal,
    apiKeyAllowedConnections,
    log,
    resilienceSettings,
    isModelAvailable,
    handleSingleModelWithTimeout,
    buildAutoCandidates,
  });
  if ("earlyResponse" in targetResolution) return targetResolution.earlyResponse;
  const { stickyWeightedLimit, getWeightedStepKeyForTarget, preScreenMap, visionSkipped } =
    targetResolution;
  const _sticky = targetResolution.sticky;
  let orderedTargets = targetResolution.orderedTargets;

  // Reset-window config for the shared per-target quota-
  // exhaustion cutoff below. The "auto" strategy already applies its own cutoff
  // via buildAutoCandidates/routableCandidates, so this only affects the other
  // 16 strategies (priority, weighted, etc.) that funnel through executeTarget.
  const quotaCutoffResetWindowConfig = resolveResetWindowConfig(config as Record<string, unknown>);

  // QA P0 diagnostics: record the order in which targets were actually attempted
  // (provider/model ids only) so a terminal combo failure can report the attempt
  // sequence alongside pool size + exhaustion reasons. Accumulates across set retries.
  const comboAttemptOrder: Array<{ provider: string; model: string }> = [];

  if (orderedTargets.length === 0) {
    // Surface a recovery hint + auto-clear the session pin after enough consecutive
    // no-target failures (silent-stop fix). Threshold of 3 prevents a one-off account
    // wipe from destroying the prompt-cache pin benefit on the next request.
    recordComboFailure(effectiveSessionId, combo.name);
    return errorResponseWithComboDiagnostics(
      404,
      "Combo has no executable targets",
      {
        poolSize: 0,
        attempted: 0,
        excluded: [],
        attemptOrder: [],
        terminalReason: "no_executable_targets",
        recovery: buildRecoveryHint("no_executable_targets"),
      },
      { code: "model_not_found", type: "invalid_request_error" }
    );
  }

  scheduleShadowRouting(
    combo,
    config,
    body,
    resolveShadowTargets(combo, config, allCombos),
    handleSingleModel,
    isModelAvailable,
    strategy,
    log
  );

  // Collect execution keys registered by _registerExecutionCandidates above (auto strategy).
  // We snapshot them now so cleanup can happen after the attempt loop finishes.
  const _registeredExecutionKeys = orderedTargets.map((t) => t.executionKey).filter(Boolean);

  let globalAttempts = 0;

  // Cooldown-aware retry (Variante A). Originally quota-share (qtSd/) only;
  // extended to "auto" combos too (a 2-model "default" auto combo
  // hitting Gemini TPM/RPM on both targets was crystallizing a 503 "all
  // targets exhausted" after ~6s instead of waiting out the ~60s TPM window):
  // when the set loop would crystallize a 429 model_cooldown because the
  // target hit a SHORT transient cooldown, we wait it out and re-run the
  // whole set loop instead of propagating the 429. `globalAttempts` persists
  // across these waits so MAX_GLOBAL_ATTEMPTS still bounds total work. The
  // wait happens at the crystallization point. The only semaphore slot the
  // quota-share path may hold is the FASE 2.1 per-connection concurrency slot
  // (acquired once around dispatchWithCooldownRetry below); it is intentionally
  // kept across the wait so the account stays "busy", and is released by the
  // outer finally — not here.
  //
  // The set loop is wrapped in a small recursive closure rather than an extra
  // labelled `while (true)` so the loop body keeps its original indentation; a
  // wait+redispatch is a tail `return dispatchWithCooldownRetry()`, which
  // re-runs ONLY the set loop (selection / shadow routing / setup above stay
  // untouched), preserving the pre-existing `continue`-to-top-of-set-loop
  // semantics exactly.
  const comboCooldownWaitEnabled = isComboCooldownWaitEligible(
    strategy,
    resilienceSettings.comboCooldownWait
  );
  let comboCooldownAttempt = 0;
  let comboCooldownBudgetLeftMs = resilienceSettings.comboCooldownWait.budgetMs;

  // Global combo timeout: when set (>0), limits total wall-clock time the combo
  // spends iterating through targets. After each target completes, if elapsed time
  // exceeds comboTimeoutMs, remaining targets are skipped and a 504 with aggregated
  // error diagnostics is returned. 0 = disabled (backward-compatible, unlimited).
  const comboTimeoutMs = config.comboTimeoutMs || 0;
  const comboStartTime = Date.now();
  let comboExpired = false;
  // Accumulator for per-model error details across targets in the current set try.
  // Reset at the start of each set retry (same lifecycle as lastError/recordedAttempts).
  let comboErrors: Array<{ model: string; status: number; error: string }> = [];

  // FASE 2.1: per-connection concurrency limit for quota-share. The gating in
  // selectQuotaShareTarget is fail-open and cannot hard-limit a single-connection
  // pool, so we serialize concurrent requests to the selected account through a
  // per-connection semaphore. Enabled only for quota-share combos (the cap is the
  // account's) and gated by the kill-switch; the slot wraps the whole dispatch.
  const quotaShareConcurrencyEnabled =
    strategy === "quota-share" && resilienceSettings.quotaShareConcurrencyLimit.enabled;

  const dispatchWithCooldownRetry = async (): Promise<Response> => {
    // Hoisted OUTSIDE the setTry loop (not reset each iteration) so they
    // persist across set retries. Without this, a combo whose targets all get
    // locked out on setTry 0 would have every SUBSEQUENT setTry pre-skip both
    // targets via the isModelLocked check (no real dispatch, so these are never
    // touched) — and the wait/crystallize decision below only runs on the FINAL
    // setTry, which would see lastStatus/earliestRetryAfter reset to null and
    // wrongly fall into the generic "all accounts inactive" 503 instead of ever
    // reaching the cooldown-aware wait, even though a real 429 with a known
    // retry-after WAS observed earlier in the same dispatch (live incident:
    // 6.9s to a 503 despite both
    // targets reporting a clean 40s rate_limit lockout on the first attempt).
    let lastError: string | null = null;
    let earliestRetryAfter: ComboRetryAfter | null = null;
    let lastStatus: number | null = null;
    // The first step answer that was a refusal with no output: sent when no step answers.
    let refusedAnswer: Response | null = null;
    // Every failed step's status, and whether every 429 among them was a used-up usage window:
    // the final answer is a 429 only when every step was refused for a limit.
    const stepStatuses: number[] = [];
    let limitsAreUsageLimits = true;

    // Why targets were skipped without a request, for the answer when none could be asked.
    let skipTally = newComboSkipTally();
    for (let setTry = 0; setTry <= maxSetRetries; setTry++) {
      skipTally = newComboSkipTally();
      // Per-set-iteration set of providers whose quota is fully exhausted.
      // Reset each retry so providers excluded in a previous attempt get another chance.
      const exhaustedProviders = new Set<string>();
      const exhaustedConnections = new Set<string>();
      const transientRateLimitedProviders = new Set<string>();
      if (setTry > 0) {
        log.info("COMBO", `All targets failed — retrying set (${setTry}/${maxSetRetries})`);
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, setRetryDelayMs);
          signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve(undefined);
            },
            { once: true }
          );
        });
        if (signal?.aborted) {
          log.info("COMBO", "Client disconnected during set retry delay — aborting");
          return errorResponse(499, "Client disconnected");
        }
      }

      const startTime = Date.now();
      // Targets skipped ahead of the first one because they cannot see count as fallbacks.
      let fallbackCount = visionSkipped;
      let recordedAttempts = 0;
      comboErrors = [];

      // QA P0: assemble a sanitized diagnostic trace from the state already in scope
      // (pool size + this set-try's exhausted providers/connections + attempt order +
      // a terminal-reason code). Never touches keys/tokens — provider/model ids only.
      // Silent-stop fix: include a `recovery` hint (action verb + human next-step) so the
      // OC plugin + non-header-aware clients can render an actionable error instead of an
      // opaque 5xx. The optional `retryAfterSeconds` carries the upstream Retry-After hint.
      const buildComboDiag = (
        terminalReason: string,
        retryAfterSeconds?: number
      ): ComboDiagnostics => ({
        poolSize: orderedTargets.length,
        attempted: recordedAttempts,
        excluded: [
          ...[...exhaustedProviders].map((p) => ({ provider: p, reason: "exhausted" })),
          ...[...exhaustedConnections].map((c) => ({
            provider:
              orderedTargets.find((t) => t.connectionId === c)?.provider ||
              comboAttemptOrder[comboAttemptOrder.length - 1]?.provider ||
              "unknown",
            reason: `exhausted_connection:${String(c).slice(0, 8)}`,
          })),
        ],
        attemptOrder: comboAttemptOrder,
        terminalReason,
        recovery: buildRecoveryHint(terminalReason, retryAfterSeconds),
      });

      let globalResolve: ((res: Response) => void) | null = null;
      const globalPromise = new Promise<Response>((res) => {
        globalResolve = res;
      });
      const runningTasks = new Set<Promise<void>>();
      let anySuccess = false;
      const abortControllers = new Map<number, AbortController>();
      const zeroLatencyOptimizationsEnabled = config.zeroLatencyOptimizationsEnabled === true;

      const executeTarget = async (
        i: number
      ): Promise<{ ok: boolean; response?: Response } | null> => {
        const target = orderedTargets[i];
        const modelStr = target.modelStr;
        const rawModel = parseModel(modelStr).model || modelStr;
        const provider = target.provider;

        const cb = getCircuitBreaker(provider);
        const breakerStatus = cb.getStatus();
        if (breakerStatus.state === "OPEN") {
          noteCoolingSkip(skipTally, breakerStatus.retryAfterMs);
          log.info("COMBO", `Skipping ${modelStr} — circuit breaker OPEN for ${provider}`);
          if (i > 0) fallbackCount++;
          return null;
        }

        if (
          resilienceSettings.providerCooldown.enabled &&
          Boolean(provider && provider !== "unknown") &&
          isProviderInCooldown(provider, target.connectionId ?? undefined, resilienceSettings)
        ) {
          noteCoolingSkip(
            skipTally,
            getRemainingCooldownMs(provider, target.connectionId ?? undefined, resilienceSettings)
          );
          log.info("COMBO", `Skipping ${modelStr} — provider ${provider} in global cooldown`);
          if (i > 0) fallbackCount++;
          return null;
        }

        // Use pre-screened profile if available, otherwise fetch on demand
        const preScreenEntry = preScreenMap.get(target.executionKey);
        const profile = preScreenEntry?.profile ?? (await getRuntimeProviderProfile(provider));

        const allowRateLimitedConnection =
          Boolean(provider && provider !== "unknown") &&
          transientRateLimitedProviders.has(provider);
        const targetForAttempt = allowRateLimitedConnection
          ? {
              ...target,
              allowRateLimitedConnection: true,
              modelAbortSignal: abortControllers.get(i)!.signal,
            }
          : { ...target, modelAbortSignal: abortControllers.get(i)!.signal };

        // Skip targets already known-exhausted this request (shared predicate).
        const exhaustedSkip = getExhaustedTargetSkipReason(
          target,
          exhaustedProviders,
          exhaustedConnections
        );
        if (exhaustedSkip) {
          noteOtherSkip(skipTally);
          log.info("COMBO", exhaustedSkip);
          if (i > 0) fallbackCount++;
          return null;
        }

        // Pre-check: skip models locked by the resilience system (model-level lockout)
        if (provider && rawModel && isModelLocked(provider, target.connectionId || "", rawModel)) {
          noteCoolingSkip(
            skipTally,
            getModelLockoutInfo(provider, target.connectionId || "", rawModel)?.remainingMs
          );
          log.info("COMBO", `Skipping ${modelStr} — model locked by resilience (cooldown active)`);
          if (i > 0) fallbackCount++;
          return null;
        }

        // Honor the same opt-in quota-exhaustion cutoff the
        // "auto" strategy already applies (buildAutoCandidates), for every other
        // strategy (priority, weighted, etc.). Strictly scoped per (provider,
        // connectionId): a 0%-remaining connection is skipped here, but sibling
        // connections/models on the same provider are untouched — the provider
        // circuit breaker is never touched by this check. The "auto" strategy is
        // excluded to avoid a redundant duplicate fetch — it already filtered its
        // candidate pool via `routableCandidates` before reaching this loop.
        if (strategy !== "auto" && provider && target.connectionId) {
          const quotaCutoff = await resolveQuotaExhaustionCutoffForTarget(
            provider,
            target.connectionId,
            resilienceSettings,
            quotaCutoffResetWindowConfig,
            combo.name,
            log
          );
          if (quotaCutoff.blocked) {
            noteOtherSkip(skipTally);
            log.info(
              "COMBO",
              `Skipping ${modelStr} — quota exhaustion cutoff (${quotaCutoff.reason || "quota_exhausted"})`
            );
            if (i > 0) fallbackCount++;
            return null;
          }
        }

        // Pre-screen snapshot is NOT used as a permanent skip — availability
        // is always re-checked via isModelAvailable below because connection
        // cooldowns can expire between setTry retries, making a previously
        // unavailable target available again.  Circuit-breaker-OPEN providers
        // are already caught by the dedicated breaker check above.
        if (isModelAvailable) {
          const available = await isModelAvailable(modelStr, targetForAttempt);
          if (!available) {
            noteOtherSkip(skipTally);
            log.debug?.(
              "COMBO",
              `Skipping ${modelStr} — no credentials available or model excluded`
            );
            if (i > 0) fallbackCount++;
            return null;
          }
        }

        // Credential gate: skip targets with known-bad credentials (fail-fast)
        const connectionId = target.connectionId as string | undefined;
        if (connectionId) {
          const gateResult = checkCredentialGate(connectionId, provider, modelStr);
          if (gateResult.allowed === false) {
            logCredentialSkip(log, modelStr, gateResult.reason || "Credential gate blocked");
            if (i > 0) fallbackCount++;
            return null;
          }
        }

        // Retry loop for transient errors
        for (let retry = 0; retry <= maxRetries; retry++) {
          // Bail out immediately if the client has disconnected
          if (signal?.aborted) {
            log.info("COMBO", `Client disconnected — aborting combo loop before model ${modelStr}`);
            return { ok: false, response: errorResponse(499, "Client disconnected") };
          }
          globalAttempts++;
          if (globalAttempts > MAX_GLOBAL_ATTEMPTS) {
            log.warn(
              "COMBO",
              `Maximum combo attempts (${MAX_GLOBAL_ATTEMPTS}) exceeded across all targets and fallbacks. Terminating loop to prevent runaway background requests.`
            );
            // Actionable failure instead of an opaque 503 when every candidate
            // failed the same recoverable way. If the dominant cause was reasoning
            // models exhausting a too-small max_tokens budget (no content output),
            // retrying other models can't help — tell the caller to raise max_tokens.
            // Silent-stop fix: bump the consecutive-failure counter for this session-combo pair
            // so the pin gets cleared on the 3rd attempt (recovery.next_step tells the client).
            const reasoningExhausted = /reasoning consumed \d+\/\d+ tokens/.test(lastError || "");
            const failureReason = reasoningExhausted
              ? "reasoning_budget_exhausted"
              : "max_attempts_exceeded";
            recordComboFailure(effectiveSessionId, combo.name);
            return {
              ok: false,
              response: errorResponseWithComboDiagnostics(
                503,
                reasoningExhausted
                  ? "All combo candidates exhausted their token budget on reasoning without producing content. Increase max_tokens — reasoning models need a larger budget to emit content."
                  : "Maximum combo retry limit reached",
                buildComboDiag(failureReason)
              ),
            };
          }
          // Predictive TTFT Circuit Breaker (skip slow models)
          if (
            zeroLatencyOptimizationsEnabled &&
            config.predictiveTtftMs &&
            config.predictiveTtftMs > 0 &&
            retry === 0
          ) {
            const cMetrics = getComboMetrics(combo.name);
            if (cMetrics) {
              const targetKey = orderedTargets[i].executionKey || modelStr;
              const m = cMetrics.byTarget[targetKey] || cMetrics.byModel[modelStr];
              if (shouldSkipForPredictedTtft(m, config.predictiveTtftMs)) {
                log.warn(
                  "COMBO",
                  `Predictive TTFT Circuit Breaker: skipping ${modelStr} (avg ${m.avgLatencyMs}ms > max ${config.predictiveTtftMs}ms)`
                );
                return null;
              }
            }
          }

          if (retry > 0) {
            log.info(
              "COMBO",
              `Retrying ${modelStr} in ${retryDelayMs}ms (attempt ${retry + 1}/${maxRetries + 1})`
            );
            await new Promise((resolve) => {
              const timer = setTimeout(resolve, retryDelayMs);
              signal?.addEventListener(
                "abort",
                () => {
                  clearTimeout(timer);
                  resolve(undefined);
                },
                { once: true }
              );
            });
            if (signal?.aborted) {
              log.info("COMBO", `Client disconnected during retry delay — aborting`);
              return { ok: false, response: errorResponse(499, "Client disconnected") };
            }
          }

          log.info(
            "COMBO",
            `Trying model ${i + 1}/${orderedTargets.length}: ${modelStr}${retry > 0 ? ` (retry ${retry})` : ""}`
          );
          emit("combo.target.attempt", {
            comboName: combo.name,
            targetIndex: i,
            provider,
            model: modelStr,
            timestamp: Date.now(),
            strategy,
          });
          // QA P0 diagnostics: capture the attempt order (provider/model ids only).
          comboAttemptOrder.push({ provider: provider ?? "unknown", model: modelStr });

          // Copy-on-write, not a deep clone (9.53 MiB at 3 targets). Writes here are
          // top-level scalars.
          let attemptBody = { ...(body as Record<string, unknown>) } as typeof body;

          // Proactive Context Compression for fallbacks (Zero-Latency optimization)
          if (
            zeroLatencyOptimizationsEnabled &&
            i > 0 &&
            config.fallbackCompressionMode &&
            config.fallbackCompressionMode !== "off"
          ) {
            const { estimateTokens } = await import("./contextManager.ts");
            // Object, not JSON.stringify — the string branch mis-counts inline images.
            const estimatedTokens = estimateTokens(attemptBody);
            if (estimatedTokens > (config.fallbackCompressionThreshold ?? 1000)) {
              const { applyCompression } = await import("./compression/strategySelector.ts");
              const compressionResult = applyCompression(
                attemptBody,
                config.fallbackCompressionMode as CompressionMode,
                // Opt into the TV1 bail-out so a throwing fallback engine is SKIPPED rather than
                // propagating out of executeTarget and being swallowed as a "Speculative task
                // error" (which silently drops this combo target). minGainPercent:0 keeps the
                // advance behavior identical to the default path — this only adds skip-on-throw.
                { model: modelStr, bailout: { enabled: true, minGainPercent: 0 } }
              );
              if (compressionResult.compressed) {
                log.info(
                  "COMBO",
                  `Proactive fallback compression applied (${config.fallbackCompressionMode}): ${estimatedTokens} -> ${compressionResult.stats?.compressedTokens} tokens`
                );
                attemptBody = compressionResult.body;
              }
            }
          }

          // Universal handoff: inject existing handoff if model changed
          if (
            universalHandoffConfig.enabled &&
            relayOptions?.sessionId &&
            !(body as Record<string, unknown>)?.[SKIP_UNIVERSAL_HANDOFF_FLAG]
          ) {
            const lastModel = getLastSessionModel(relayOptions.sessionId, combo.name);
            if (lastModel && lastModel !== modelStr) {
              const existingHandoff = getHandoff(relayOptions.sessionId, combo.name);
              attemptBody = injectUniversalHandoffBody(
                attemptBody, // Use the cloned body to maintain isolation
                lastModel,
                modelStr,
                `Model routing: ${lastModel} → ${modelStr}`,
                existingHandoff
              );
            }
          }

          // Reasoning models can spend the whole output budget on
          // reasoning. Only add headroom when the complete buffer fits inside the
          // model's known output cap; otherwise preserve the client's explicit limit.
          {
            const bodyRecord = attemptBody as Record<string, unknown>;
            const currentMaxTokens = toPositiveInteger(bodyRecord.max_tokens);
            const bufferedMaxTokens = resolveReasoningBufferedMaxTokens(
              modelStr,
              bodyRecord.max_tokens,
              { enabled: reasoningTokenBufferEnabled }
            );
            if (currentMaxTokens !== null && bufferedMaxTokens !== null) {
              bodyRecord.max_tokens = bufferedMaxTokens;
              if (bufferedMaxTokens !== currentMaxTokens) {
                log.debug?.(
                  "COMBO",
                  `Reasoning model ${modelStr}: adjusted max_tokens ${currentMaxTokens} -> ${bufferedMaxTokens}`
                );
              }
            }
          }
          // a later target is a fallback: its log row says so too, not only the headers
          const result = await runAsAnswerFallback(
            i > 0 ? { fallback: "combo-step", attempts: i } : null,
            () =>
              handleSingleModelWithTimeout(attemptBody, modelStr, {
                ...targetForAttempt,
                effectiveComboStrategy: strategy,
                failoverBeforeRetry: config.failoverBeforeRetry,
              })
          );

          // Success — validate response quality before returning
          if (result.ok) {
            const selectedConnectionId =
              result.headers?.get("X-TRouteAI-Selected-Connection-Id") ||
              result.headers?.get("x-trouteai-selected-connection-id") ||
              undefined;
            const effectiveConnectionId = selectedConnectionId || target.connectionId || "";

            // Clone BEFORE quality check — validateResponseQuality reads the body
            // via getReader() which locks the stream. The clone's body is consumed
            // by the quality check; the original stays unlocked for piping.
            let qualityClone: Response;
            try {
              qualityClone = result.clone();
            } catch {
              qualityClone = result;
            }
            const quality = await validateResponseQuality(
              qualityClone,
              clientRequestedStream,
              log,
              config.responseValidation,
              {
                holdReasoning: comboStepHoldsReasoning(
                  target.provider,
                  i < orderedTargets.length - 1
                ),
              }
            );
            releaseQualityClone(qualityClone, result, quality);
            if (!quality.valid) {
              releaseRejectedQualityResponse(qualityClone, result);
              log.warn(
                "COMBO",
                `Model ${modelStr} returned 200 but failed quality check: ${quality.reason}`
              );
              // A quality-rejected 200 never marks the connection row
              // unhealthy, so the sticky pin's lazy headroom recheck would never
              // catch it either — release it here, on the failing response.
              if (quality.refused && quality.refusedBody !== undefined && !refusedAnswer) {
                refusedAnswer = new Response(quality.refusedBody, {
                  status: result.status,
                  headers: result.headers,
                });
              }
              releaseStickyPinOnFailure(_sticky.messageHash, effectiveConnectionId);
              recordComboRequest(combo.name, modelStr, {
                success: false,
                latencyMs: Date.now() - startTime,
                fallbackCount,
                strategy,
                target: toRecordedTarget(target),
              });
              recordedAttempts++;
              // Set terminal state so the fallback doesn't emit
              // misleading ALL_ACCOUNTS_INACTIVE when the real issue is quality.
              lastError = `Upstream response failed quality validation: ${quality.reason}`;
              lastStatus = 502;
              stepStatuses.push(502);
              if (i > 0) fallbackCount++;
              // A refusal is about this request, not the model: no lockout for it.
              if (provider && rawModel && !quality.refused) {
                const mlSettings = resolveModelLockoutSettings(settings);
                if (mlSettings.enabled && mlSettings.errorCodes.includes(502)) {
                  recordModelLockoutFailure(
                    provider,
                    target.connectionId || "",
                    rawModel,
                    "quality_failure",
                    502,
                    mlSettings.baseCooldownMs,
                    profile,
                    {
                      exactCooldownMs: mlSettings.useExponentialBackoff
                        ? 0
                        : mlSettings.baseCooldownMs,
                      maxCooldownMs: mlSettings.maxCooldownMs,
                    }
                  );
                }
              }
              emit("combo.target.failed", {
                comboName: combo.name,
                targetIndex: i,
                provider,
                model: modelStr,
                error: `Quality: ${quality.reason}`,
                latencyMs: Date.now() - startTime,
              });
              return null;
            }

            // Success decay: a healthy response walks the model's lockout failure
            // count back down (and eventually clears an expired lockout entirely).
            if (provider && rawModel) {
              const dcResult = decayModelFailureCount(provider, effectiveConnectionId, rawModel);
              if (dcResult.cleared) {
                log.info("COMBO", `Model ${modelStr} fully recovered — lockout cleared`);
              } else if (dcResult.newFailureCount > 0) {
                log.debug(
                  "COMBO",
                  `Model ${modelStr} decayed to failureCount=${dcResult.newFailureCount}`
                );
              }
            }

            const latencyMs = Date.now() - startTime;
            emit("combo.target.succeeded", {
              comboName: combo.name,
              targetIndex: i,
              provider,
              model: modelStr,
              latencyMs,
            });
            log.info(
              "COMBO",
              `Model ${modelStr} succeeded (${latencyMs}ms, ${fallbackCount} fallbacks)`
            );
            recordComboRequest(combo.name, modelStr, {
              success: true,
              latencyMs,
              fallbackCount,
              strategy,
              target: toRecordedTarget(target),
            });
            recordedAttempts++;

            // Reset cooldown on success
            if (provider && provider !== "unknown") {
              recordProviderSuccess(provider, effectiveConnectionId || undefined);
            }
            if (strategy === "weighted" && stickyWeightedLimit > 1) {
              const stickySuccessKey = getWeightedStepKeyForTarget(target);
              if (stickySuccessKey) {
                recordStickyWeightedSuccess(combo.name, stickySuccessKey, stickyWeightedLimit);
              }
            }
            // Webhook fan-out: best-effort, never blocks the response stream.
            notifyWebhookEvent("request.completed", {
              combo: combo.name,
              provider,
              model: modelStr,
              account:
                typeof target.label === "string" && target.label.trim().length > 0
                  ? target.label.trim()
                  : "",
              accountId: effectiveConnectionId ?? "",
              latencyMs,
              fallbackCount,
            });

            // Silent-stop fix: reset the consecutive-failure counter for this session-combo pair
            // on every successful dispatch so a transient recovery doesn't get "credited" against
            // the threshold the user already paid through to clear the stale pin.
            if (effectiveSessionId) {
              clearComboFailureTracking(effectiveSessionId, combo.name);
            }
            // Context cache pinning: record model usage for session-based pinning
            // (independent of universal handoff — always fires when context_cache_protection is on)
            // Write under the SAME effectiveSessionId used by the read site so a
            // sessionless conversation re-pins to this model on its next turn.
            if (
              combo.context_cache_protection &&
              effectiveSessionId &&
              !(body as Record<string, unknown>)?.[SKIP_UNIVERSAL_HANDOFF_FLAG]
            ) {
              recordSessionModelUsage(
                effectiveSessionId,
                combo.name,
                modelStr,
                provider,
                target.connectionId ?? undefined
              );
            }

            // Universal handoff: record model usage for session
            if (
              universalHandoffConfig.enabled &&
              relayOptions?.sessionId &&
              !(body as Record<string, unknown>)?.[SKIP_UNIVERSAL_HANDOFF_FLAG]
            ) {
              const prevModel = getLastSessionModel(relayOptions.sessionId, combo.name);
              recordSessionModelUsage(
                relayOptions.sessionId,
                combo.name,
                modelStr,
                provider,
                target.connectionId ?? undefined
              );
              if (prevModel && prevModel !== modelStr) {
                const handoffSourceMessages =
                  Array.isArray(body?.messages) && body.messages.length > 0
                    ? body.messages
                    : Array.isArray(body?.input)
                      ? body.input
                      : [];

                maybeGenerateUniversalHandoff({
                  sessionId: relayOptions.sessionId,
                  comboName: combo.name,
                  messages: handoffSourceMessages as MessageLike[],
                  prevModel,
                  currModel: modelStr,
                  universalConfig: universalHandoffConfig,
                  handleSingleModel: handleSingleModelWithTimeout,
                });
              }
            }
            // Context-relay intentionally splits responsibilities:
            // combo.ts decides whether a successful turn should generate a handoff,
            // while chat.ts injects the handoff after the real connectionId is resolved.
            if (
              strategy === "context-relay" &&
              relayOptions?.sessionId &&
              relayConfig &&
              relayConfig.handoffProviders.includes(provider) &&
              provider === "codex"
            ) {
              const connectionId = getSessionConnection(relayOptions.sessionId);
              if (connectionId) {
                const quotaInfo = await fetchCodexQuota(connectionId).catch(() => null);
                if (quotaInfo) {
                  const resetCandidates = [
                    quotaInfo.windows?.session?.resetAt,
                    quotaInfo.windows?.weekly?.resetAt,
                    quotaInfo.resetAt,
                  ]
                    .filter(
                      (value): value is string => typeof value === "string" && value.length > 0
                    )
                    .sort((a, b) => a.localeCompare(b));
                  const handoffSourceMessages =
                    Array.isArray(body?.messages) && body.messages.length > 0
                      ? body.messages
                      : Array.isArray(body?.input)
                        ? body.input
                        : [];

                  maybeGenerateHandoff({
                    sessionId: relayOptions.sessionId,
                    comboName: combo.name,
                    connectionId,
                    percentUsed: quotaInfo.percentUsed,
                    messages: handoffSourceMessages,
                    model: modelStr,
                    expiresAt: resetCandidates[0] || null,
                    config: relayConfig,
                    handleSingleModel: handleSingleModelWithTimeout,
                  });
                }
              }
            }
            if (_sticky.messageHash && target.connectionId)
              recordStickyBinding(_sticky.messageHash, target.connectionId); // LKGP:
            if (provider) {
              const connId = effectiveConnectionId || undefined;
              void (async () => {
                try {
                  const { setLKGP } = await import("../../src/lib/localDb");
                  await Promise.all([
                    setLKGP(combo.name, target.executionKey, provider, connId),
                    setLKGP(combo.name, combo.id || combo.name, provider, connId),
                  ]);
                } catch (err) {
                  log.warn(
                    "COMBO",
                    "Failed to record Last Known Good Provider. This is non-fatal.",
                    {
                      err,
                    }
                  );
                }
              })();
            }

            // A later target answered: the client is told (targets before it were skipped
            // or failed), never served another model silently.
            return {
              ok: true,
              response:
                i > 0
                  ? withTRouteAIRoutingHeaders(result, {
                      fallback: "combo-step",
                      fallbackAttempts: i,
                    })
                  : result,
            };
          }

          // Extract error info from response
          let errorText = result.statusText || "";
          let errorBody: ComboErrorBody = null;
          let retryAfter: ComboRetryAfter | null = null;
          try {
            const cloned = result.clone();
            try {
              const text = await cloned.text();
              if (text) {
                errorText = text.substring(0, 500);
                errorBody = JSON.parse(text);
                const parsedError = errorBody?.error;
                errorText =
                  (typeof parsedError === "object" && parsedError?.message) ||
                  (typeof parsedError === "string" ? parsedError : null) ||
                  errorBody?.message ||
                  errorText;
                // Live incident (log id 1784457764961-73 follow-up): the pre-dispatch
                // "all credentials cooling down" rejection (buildModelCooldownBody /
                // handleNoCredentials in src/sse/handlers/chatHelpers.ts) nests its
                // retry hint as error.retry_after (ISO string) / error.reset_seconds
                // (seconds), not the top-level `retryAfter` every other 429 shape
                // uses. Without this fallback, lastStatus gets recorded (fixed above)
                // but earliestRetryAfter stays null, so the final check falls through
                // to the generic "all combo models unavailable" error instead of ever
                // reaching the cooldown-wait decision — same class of bug, different
                // response shape.
                const nestedRetryAfter =
                  typeof parsedError === "object" ? (parsedError?.retry_after ?? null) : null;
                const nestedResetSeconds =
                  typeof parsedError === "object" ? (parsedError?.reset_seconds ?? null) : null;
                retryAfter =
                  errorBody?.retryAfter ||
                  nestedRetryAfter ||
                  (typeof nestedResetSeconds === "number" && nestedResetSeconds > 0
                    ? new Date(Date.now() + nestedResetSeconds * 1000).toISOString()
                    : null);
              }
            } catch {
              /* Clone parse failed */
            }
          } catch {
            /* Clone failed */
          }

          if (result.status === 429) {
            retryAfter = retryAfter || retryAfterFromRateLimitAnswer(result);
            if (!isUsageLimitAnswer(result)) limitsAreUsageLimits = false;
          }

          // Track earliest retryAfter
          if (
            retryAfter &&
            (!earliestRetryAfter || new Date(retryAfter) < new Date(earliestRetryAfter))
          ) {
            earliestRetryAfter = retryAfter;
          }

          // Normalize error text
          if (typeof errorText !== "string") {
            try {
              errorText = JSON.stringify(errorText);
            } catch {
              errorText = String(errorText);
            }
          }

          const isStreamReadinessFailure =
            (result.status === 502 || result.status === 504) &&
            isStreamReadinessFailureErrorBody(errorBody);

          // FIX 5: a local per-API-key token-limit 429 must not cool shared accounts.
          const isTokenLimitBreach =
            result.status === 429 && isTokenLimitBreachErrorBody(errorBody);

          // Status 499 means client disconnected — stop combo loop immediately.
          // There is no point trying fallback models when nobody is listening.
          if (result.status === 499) {
            log.info("COMBO", `Client disconnected (499) during ${modelStr} — stopping combo loop`);
            recordComboRequest(combo.name, modelStr, {
              success: false,
              latencyMs: Date.now() - startTime,
              fallbackCount,
              strategy,
              target: toRecordedTarget(target),
            });
            recordedAttempts++;
            // executeTarget must return the {ok,response} contract — a raw Response
            // here makes the speculative loop's res.ok/res.response checks both miss,
            // so the combo would wrongly fall through to the next model after a 499.
            return { ok: false, response: result };
          }

          // Combo fallback is target-level orchestration: a non-ok target response is
          // treated as local to that target and the combo continues to the next target.
          // Error classification is retained only for retry/cooldown pacing; it must
          // not decide whether fallback happens, including for generic 400 responses.
          const rawError = errorBody?.error;
          const structuredError =
            rawError && typeof rawError === "object"
              ? {
                  // Upstream JSON may carry a numeric `code`/`type` (e.g. {"code":40001}).
                  // Coerce to string if present instead of discarding, so downstream string
                  // ops (.toLowerCase, .startsWith) can run safely without type crashes.
                  code:
                    (rawError as Record<string, unknown>).code !== undefined &&
                    (rawError as Record<string, unknown>).code !== null
                      ? String((rawError as Record<string, unknown>).code)
                      : undefined,
                  type:
                    (rawError as Record<string, unknown>).type !== undefined &&
                    (rawError as Record<string, unknown>).type !== null
                      ? String((rawError as Record<string, unknown>).type)
                      : undefined,
                }
              : undefined;
          // A Claude 403 that is not about the account belongs to the request: the next target
          // still gets the request, but the account keeps its state (no lockout, no cooldown).
          const scopedFailure =
            isScopedFailure(result.status, errorText, structuredError) ||
            (result.status === 403 && isClaudeRequestScopedError(provider, 403, errorText));

          // Input-bound request-scoped failures (context_length_exceeded) are
          // deterministic for the same input — retrying on other accounts of the same
          // model will fail identically. Short-circuit the combo immediately with the
          // original error instead of burning MAX_GLOBAL_ATTEMPTS.
          // Scoped to homogeneous remainders only: a heterogeneous combo may
          // have a later target with a different, larger context window that would
          // NOT reject the same input — isContextOverflow400 below exists precisely to
          // let that case fall through, so only short-circuit when every remaining
          // target is the same model (the "retrying will fail identically" premise
          // only holds within a homogeneous same-model pool).
          const remainingTargets = orderedTargets.slice(i + 1);
          const remainderIsHomogeneous = remainingTargets.every(
            (nextInPool) => nextInPool.modelStr === modelStr
          );
          // Kiro's too-long answer carries no code, only the words ("prompt is too long"); the
          // words count only for a provider whose every account has the same window.
          const isInputBoundFailure =
            (isInputBoundRequestFailure(structuredError) ||
              isTooLongOnEveryAccount(provider, result.status, errorText)) &&
            remainderIsHomogeneous;
          if (isInputBoundFailure) {
            log.warn(
              "COMBO",
              `Input-bound request failure from ${modelStr} — aborting combo (same input will fail identically on every account)`
            );
            recordComboRequest(combo.name, modelStr, {
              success: false,
              latencyMs: Date.now() - startTime,
              fallbackCount,
              strategy,
              target: toRecordedTarget(target),
            });
            recordedAttempts++;
            if (i > 0) fallbackCount++;
            return { ok: false, response: result };
          }
          const fallbackResult = checkFallbackError(
            result.status,
            errorText,
            0,
            null,
            provider,
            result.headers,
            profile,
            structuredError
          );
          const { cooldownMs } = fallbackResult;
          // A parsed upstream quota reset (e.g. Antigravity "Resets in 92h27m28s")
          // arrives in `quotaResetHintMs` — it bypasses the operator-gated
          // `useUpstreamRetryHints` connection-cooldown setting. Mirror the
          // single-model path (src/sse/services/auth.ts): when the retry hint was
          // already honored, `cooldownMs` IS the upstream value; otherwise prefer the
          // parsed quota reset — even when it is SHORTER than the fallback cooldown
          // (e.g. subscription-quota 1h default vs a real "resets in 10m").
          // `selectLockoutCooldownMs` still ignores hints at/below the base cooldown,
          // so absent/tiny hints keep the exponential-backoff behavior.
          const lockoutHintMs =
            fallbackResult.usedUpstreamRetryHint === true
              ? cooldownMs
              : (fallbackResult.quotaResetHintMs ?? 0);
          // lockoutHintMs is only ever nonzero when it traces back to
          // a genuine upstream signal (usedUpstreamRetryHint or a parsed quotaResetHintMs)
          // — never a synthetic estimate. Tell recordModelLockoutFailure to honor it
          // exactly instead of clamping it to maxCooldownMs (the cap still applies
          // to the exponential-backoff / synthetic-default paths).
          const lockoutHintVerified = lockoutHintMs > 0;
          const selectedConnectionId =
            result.headers?.get("X-TRouteAI-Selected-Connection-Id") ||
            result.headers?.get("x-trouteai-selected-connection-id") ||
            undefined;
          const targetWithConnection = selectedConnectionId
            ? { ...target, connectionId: selectedConnectionId }
            : target;

          // Classify the upstream error and update the exhaustion sets
          // (shared with handleRoundRobinCombo). Returns whether the provider is fully exhausted.
          const providerExhausted = applyComboTargetExhaustion(targetWithConnection, {
            result,
            fallbackResult,
            errorText,
            rawModel,
            isTokenLimitBreach,
            allAccountsRateLimited: false,
            sets: { exhaustedProviders, exhaustedConnections, transientRateLimitedProviders },
            log,
            tag: "COMBO",
            exhaustedLogLevel: "info",
            structuredError,
            pinnedConnectionId: target.connectionId ?? null,
          });
          // This connection was just classified as provider/connection-level
          // exhausted — if it's the currently sticky-bound one, release the pin now
          // rather than waiting for the next turn's lazy headroom/status recheck.
          releaseStickyPinOnFailure(_sticky.messageHash, targetWithConnection.connectionId);

          // Prevent infinite fallback loops with 400 Bad Request errors that are genuinely
          // body-specific (malformed JSON, bad format, missing required fields).
          // These should NOT stop the combo:
          // - Context overflow: different models have different context windows
          // - Max_tokens / param errors: different models have different output limits
          // - Model access denied / "not supported": different providers serve different
          //   model sets — keep the model in the combo and try the next target.
          // Wrapper words like "invalid" / "bad request" still stop only when the text is
          // NOT model-scoped (e.g. "invalid message format").
          if (
            result.status === 400 &&
            fallbackResult.shouldFallback &&
            !isContextOverflow400(errorText) &&
            !isParamValidation400(errorText) &&
            !isModelScoped400(errorText) &&
            (errorText.toLowerCase().includes("context") ||
              errorText.toLowerCase().includes("prompt") ||
              errorText.toLowerCase().includes("token") ||
              errorText.toLowerCase().includes("malformed") ||
              errorText.toLowerCase().includes("invalid") ||
              errorText.toLowerCase().includes("bad request"))
          ) {
            log.warn(
              "COMBO",
              `400 Bad Request with body-specific error detected on ${modelStr} — skipping fallback to other targets to prevent infinite loop`
            );
            // Record the failure and break to avoid trying other targets with the same bad request
            recordComboRequest(combo.name, modelStr, {
              success: false,
              latencyMs: Date.now() - startTime,
              fallbackCount,
              strategy,
              target: toRecordedTarget(target),
            });
            recordedAttempts++;
            lastError = errorText || String(result.status);
            comboErrors.push({
              model: modelStr,
              status: result.status,
              error: errorText || String(result.status),
            });
            lastStatus = result.status;
            stepStatuses.push(result.status);
            if (i > 0) fallbackCount++;
            log.warn("COMBO", `Model ${modelStr} failed with body-specific error, stopping combo`);
            // Surface the 400 via the {ok,response} contract so the OUTER
            // target loop resolves the combo and stops. A bare `break` here only
            // exits the inner retry loop; executeTarget then returns null, which
            // the outer loop treats as "this target produced nothing" and advances
            // to the next model — so the guard failed to stop fallback and a combo
            // of N body-rejecting targets tried all N. Mirrors the 499 path above.
            return { ok: false, response: result };
          }

          // Trigger shared provider circuit breaker for 5xx errors and connection failures. If the
          // next target is on the same provider, don't mark it failed (a different model may still
          // succeed) — EXCEPT a proxy-unreachable failure, which poisons every model alike.
          // When fallbackResult.skipProviderBreaker is set (embedded service supervisor outage
          // signalled via X-TRouteAI-Fallback-Hint: connection_cooldown) apply cooldown only — never trip.
          const nextTarget = orderedTargets[i + 1];
          const sameProviderNext =
            typeof nextTarget?.provider === "string" && nextTarget.provider === provider;
          if (
            shouldRecordProviderBreakerFailure({
              isStreamReadinessFailure,
              status: result.status,
              sameProviderNext,
              skipProviderBreaker: fallbackResult.skipProviderBreaker,
              requestScopedFailure: scopedFailure,
              error: errorText,
              isProxyUnreachable: structuredError?.code === "proxy_unreachable",
            })
          ) {
            recordProviderFailure(provider, log, targetWithConnection.connectionId, profile);
          }

          // Check if this is a transient error worth retrying on same model.
          // A token-limit 429 is terminal for the client — never retry it.
          const isTransient =
            !isStreamReadinessFailure &&
            !isTokenLimitBreach &&
            [408, 429, 500, 502, 503, 504].includes(result.status);
          if (
            retry < maxRetries &&
            isTransient &&
            !providerExhausted &&
            !retryAfterOutlastsRetry(result, retryDelayMs)
          ) {
            if (
              provider &&
              rawModel &&
              isModelLocked(provider, targetWithConnection.connectionId || "", rawModel)
            ) {
              log.info("COMBO", `Skipping retry for ${modelStr} — model lockout active`);
              // Live incident (log id 1784457764961-73): earliestRetryAfter is already
              // captured above from THIS dispatch's own response, but lastStatus was
              // never recorded on this bail-out path — so once every target in the set
              // hit an existing lockout, lastStatus stayed null and the final `if
              // (!lastStatus)` check crystallized an immediate ALL_ACCOUNTS_INACTIVE 503
              // instead of ever reaching the `if (earliestRetryAfter)` cooldown-wait
              // decision below, even though a real 429 with a short (~1min) retry-after
              // was just observed. Recording it here mirrors the "done retrying" path.
              lastError = errorText || String(result.status);
              lastStatus = result.status;
              stepStatuses.push(result.status);
              if (i > 0) fallbackCount++;
              return null;
            }
            // Record model lockout immediately on the first transient failure —
            // once the model is cooling down, retrying it would waste an upstream
            // call and extend the cooldown via exponential backoff.
            let lockoutRecorded = false;
            if (provider && rawModel && retry === 0 && !scopedFailure) {
              const mlSettings = resolveModelLockoutSettings(settings);
              if (mlSettings.enabled && mlSettings.errorCodes.includes(result.status)) {
                recordModelLockoutFailure(
                  provider,
                  targetWithConnection.connectionId || "",
                  rawModel,
                  classifyLockoutReason(result.status),
                  result.status,
                  mlSettings.baseCooldownMs,
                  profile,
                  {
                    // Honor a long upstream reset (e.g. "Resets in 160h") over
                    // the short base cooldown / exponential backoff when present. The
                    // maxCooldownMs cap only applies to synthetic values — a verified
                    // upstream reset (lockoutHintVerified) bypasses it.
                    exactCooldownMs: selectLockoutCooldownMs(lockoutHintMs, mlSettings),
                    maxCooldownMs: mlSettings.maxCooldownMs,
                    // A parsed upstream quota reset is authoritative — the upstream
                    // told us exactly when it resets, so honor it in full instead of
                    // clamping to maxCooldownMs (which only bounds computed backoff).
                    exactCooldownIsUpstreamReset: lockoutHintMs > mlSettings.baseCooldownMs,
                  }
                );
                lockoutRecorded = true;
              }
            }
            if (lockoutRecorded) {
              log.info("COMBO", `Skipping retry for ${modelStr} — model lockout active`);
              // Same fix as the already-locked branch above — this is the
              // first-failure lockout path, so lastStatus needs recording here too.
              lastError = errorText || String(result.status);
              lastStatus = result.status;
              stepStatuses.push(result.status);
              if (i > 0) fallbackCount++;
              return null;
            }
            continue; // Retry same model (transient error, no lockout recorded)
          }

          // Done retrying this model
          recordComboRequest(combo.name, modelStr, {
            success: false,
            latencyMs: Date.now() - startTime,
            fallbackCount,
            strategy,
            target: toRecordedTarget(target),
          });
          recordedAttempts++;
          lastError = errorText || String(result.status);
          comboErrors.push({
            model: modelStr,
            status: result.status,
            error: errorText || String(result.status),
          });
          lastStatus = result.status;
          stepStatuses.push(result.status);
          if (i > 0) fallbackCount++;
          // Wire combo failures into the resilience dashboard (model-level lockout)
          // alongside the provider-level cooldown below — they govern different scopes.
          if (provider && rawModel && !scopedFailure) {
            const mlSettings = resolveModelLockoutSettings(settings);
            if (mlSettings.enabled && mlSettings.errorCodes.includes(result.status)) {
              recordModelLockoutFailure(
                provider,
                targetWithConnection.connectionId || "",
                rawModel,
                classifyLockoutReason(result.status),
                result.status,
                mlSettings.baseCooldownMs,
                profile,
                {
                  // Honor a long upstream reset over base/exponential cooldown.
                  // The maxCooldownMs cap only applies to synthetic values — a verified
                  // upstream reset (lockoutHintVerified) bypasses it.
                  exactCooldownMs: selectLockoutCooldownMs(lockoutHintMs, mlSettings),
                  maxCooldownMs: mlSettings.maxCooldownMs,
                  // An authoritative parsed upstream reset must be honored in full,
                  // never clamped to maxCooldownMs (which only bounds computed backoff).
                  exactCooldownIsUpstreamReset: lockoutHintMs > mlSettings.baseCooldownMs,
                }
              );
            }
          }
          log.warn("COMBO", `Model ${modelStr} failed, trying next`, { status: result.status });

          // Per-model-quota providers (Gemini, GitHub, etc.) multiplex models
          // behind one connection. A model-level 500 or 429 (RPM) must NOT cool down
          // the entire provider — sibling models may still succeed. Skip cooldown
          // recording for these providers on 500/429 errors so the next target can try.
          if (
            resilienceSettings.providerCooldown.enabled &&
            provider &&
            provider !== "unknown" &&
            !scopedFailure &&
            !(
              (result.status === 500 || result.status === 429) &&
              hasPerModelQuota(provider, rawModel)
            )
          ) {
            recordProviderCooldown(
              provider,
              targetWithConnection.connectionId ?? undefined,
              resilienceSettings
            );
          }

          const fallbackWaitMs =
            fallbackDelayMs > 0 && cooldownMs > 0 && cooldownMs <= MAX_FALLBACK_WAIT_MS
              ? Math.min(cooldownMs, fallbackDelayMs)
              : 0;
          if ([502, 503, 504].includes(result.status) && fallbackWaitMs > 0) {
            log.debug?.("COMBO", `Waiting ${fallbackWaitMs}ms before fallback to next model`);
            await new Promise((resolve) => {
              const timer = setTimeout(resolve, fallbackWaitMs);
              signal?.addEventListener(
                "abort",
                () => {
                  clearTimeout(timer);
                  resolve(undefined);
                },
                { once: true }
              );
            });
            if (signal?.aborted) {
              log.info("COMBO", `Client disconnected during fallback wait — aborting`);
              return { ok: false, response: errorResponse(499, "Client disconnected") };
            }
          }

          return null;
        }
        return null;
      };

      for (let i = 0; i < orderedTargets.length; i++) {
        if (anySuccess || comboExpired) break;

        const abortController = new AbortController();
        abortControllers.set(i, abortController);
        const onClientAbort = () => abortController.abort();
        signal?.addEventListener("abort", onClientAbort);

        const task = (async () => {
          try {
            const res = await executeTarget(i);
            if (res && !anySuccess) {
              if (res.ok) {
                anySuccess = true;
                globalResolve!(res.response!);
                for (const [idx, ac] of abortControllers.entries()) {
                  if (idx !== i) ac.abort();
                }
              } else if (res.response) {
                // Fatal error, abort combo
                anySuccess = true;
                globalResolve!(res.response);
                for (const [idx, ac] of abortControllers.entries()) {
                  if (idx !== i) ac.abort();
                }
              }
            }
          } finally {
            signal?.removeEventListener("abort", onClientAbort);
          }
        })().catch((err) => {
          const logError = log.error ?? log.warn;
          logError("COMBO", `Speculative task error for target ${i}`, err);
        });

        runningTasks.add(task);
        task.finally(() => runningTasks.delete(task));

        if (zeroLatencyOptimizationsEnabled && config.hedging && i + 1 < orderedTargets.length) {
          const hedgeDelay = resolveDelayMs(config.hedgeDelayMs, 500);
          const timeoutPromise = new Promise<void>((r) => {
            setTimeout(r, hedgeDelay);
          });
          await Promise.race([task, globalPromise, timeoutPromise]);
        } else {
          await Promise.race([task, globalPromise]);
        }

        // Global combo timeout check: after each target completes, stop trying
        // further targets if the total elapsed time exceeds comboTimeoutMs.
        if (!anySuccess && comboTimeoutMs > 0 && Date.now() - comboStartTime >= comboTimeoutMs) {
          comboExpired = true;
          log.info(
            "COMBO",
            `Combo global timeout (${comboTimeoutMs}ms) reached after ` +
              `${i + 1}/${orderedTargets.length} targets (${recordedAttempts} attempted) — stopping`
          );
        }
      }

      if (!anySuccess && runningTasks.size > 0) {
        await Promise.race([globalPromise, Promise.all([...runningTasks])]);
      }

      if (anySuccess) {
        return await globalPromise;
      }

      // Global combo timeout: return aggregated error immediately, skipping set retries.
      if (comboExpired) {
        const summary = comboErrors
          .slice(0, 5)
          .map((e) => `${e.model} (${e.status})`)
          .join(", ");
        const msg =
          `Combo global timeout (${comboTimeoutMs}ms) after ${recordedAttempts}/${orderedTargets.length} targets` +
          (comboErrors.length > 0
            ? ` | tried: ${summary}${comboErrors.length > 5 ? `... (+${comboErrors.length - 5})` : ""}`
            : "");
        const latencyMs = Date.now() - startTime;
        if (recordedAttempts === 0) {
          recordComboRequest(combo.name, null, {
            success: false,
            latencyMs,
            fallbackCount,
            strategy,
          });
        }
        notifyWebhookEvent("request.failed", {
          combo: combo.name,
          reason: "COMBO_TIMEOUT",
          latencyMs,
          fallbackCount,
        });
        return errorResponseWithComboDiagnostics(504, msg, buildComboDiag("combo_timeout"), {
          code: "COMBO_TIMEOUT",
          type: "server_error",
        });
      }

      // All models failed in this set try
      const latencyMs = Date.now() - startTime;
      if (recordedAttempts === 0) {
        recordComboRequest(combo.name, null, {
          success: false,
          latencyMs,
          fallbackCount,
          strategy,
        });
      }

      // Retry the entire set if more attempts remain
      if (setTry < maxSetRetries) continue;

      // No step answered, and one refused with no output: that refusal is the answer.
      if (refusedAnswer) return refusedAnswer;

      // All set retries exhausted — return the final error
      if (!lastStatus) {
        // A priority combo whose every account was skipped while it cools down for a short while
        // waits for the first one back, as a round-robin combo does, inside the same wait budget;
        // then it asks again in its own order. An account held back by anything without a known
        // end (switched off, used up, not allowed for the key) ends the wait at once.
        if (strategy === "priority" && orderedTargets.length > 0) {
          const now = Date.now();
          const ends = orderedTargets.map((t) => {
            const rawModel = parseModel(t.modelStr).model || t.modelStr;
            const usableAt = targetUsableAt({
              provider: t.provider,
              connectionId: t.connectionId,
              rawModel,
              slotKey: `combo:${combo.name}:${t.executionKey}`,
              providerCooldown: {
                enabled: resilienceSettings.providerCooldown.enabled,
                settings: resilienceSettings,
              },
            });
            const lockAt = accountLockEndsAt(t.connectionId, rawModel);
            return usableAt === null && lockAt === null
              ? null
              : Math.max(usableAt ?? 0, lockAt ?? 0);
          });
          const budgetMs = Number(config.queueTimeoutMs) || RR_WAIT_BUDGET_MS;
          const deadlineMs = Math.min(
            comboStartTime + budgetMs,
            comboTimeoutMs > 0 ? comboStartTime + comboTimeoutMs : Infinity
          );
          if (ends.every((at) => at !== null && at > now)) {
            const waitMs = Math.max(250, Math.min(...(ends as number[])) - now + 50);
            if (
              now + waitMs <= deadlineMs &&
              globalAttempts + orderedTargets.length * (maxRetries + 1) <= MAX_GLOBAL_ATTEMPTS
            ) {
              log.info(
                "COMBO",
                `Every account of ${combo.name} is cooling down: waiting ${seconds(waitMs)}s for the first one`
              );
              if (!(await waitUnlessLeft(waitMs, signal))) {
                log.info("COMBO", "Client disconnected while every account was cooling down");
                return errorResponse(499, "Client disconnected");
              }
              log.info(
                "COMBO",
                `Waited ${seconds(Date.now() - now)}s for the accounts of ${combo.name} to cool down; asking again`
              );
              return dispatchWithCooldownRetry();
            }
          }
        }
        notifyWebhookEvent("request.failed", {
          combo: combo.name,
          reason: "ALL_ACCOUNTS_INACTIVE",
          latencyMs,
          fallbackCount,
        });
        // Silent-stop fix: bump the failure counter so the session pin clears on the 3rd
        // consecutive all-inactive cascade; buildRecoveryHint emits `switch-combo` with a
        // next-step that points the user at /dashboard/providers.
        recordComboFailure(effectiveSessionId, combo.name);
        return errorResponseWithComboDiagnostics(
          503,
          noFreeAccountMessage(skipTally),
          buildComboDiag("all_accounts_inactive"),
          { code: "ALL_ACCOUNTS_INACTIVE", type: "service_unavailable" }
        );
      }

      const status = comboFinalStatus(stepStatuses, lastStatus);
      // Build aggregated error message with per-model failure details for diagnostics.
      const comboErrorSummary =
        comboErrors.length > 0
          ? " [" +
            comboErrors
              .slice(0, 5)
              .map((e) => `${e.model} (${e.status})`)
              .join(", ") +
            (comboErrors.length > 5 ? `... (+${comboErrors.length - 5})` : "") +
            "]"
          : "";
      const msg = (lastError || "All combo models unavailable") + comboErrorSummary;

      // Cooldown-aware retry: instead of crystallizing a transient failure, wait
      // out a SHORT cooldown and re-run the whole set loop. Guarded by the helper
      // (quota_exhausted/auth/not-found excluded, ceiling, attempts, budget).
      // MAX_GLOBAL_ATTEMPTS still bounds total dispatches. Available to ALL combo
      // strategies when enabled — entry is driven by earliestRetryAfter + the
      // real model-lockout reason, NOT by whichever target last overwrote
      // `status` (a later 403 must not skip the allow-list check for an earlier
      // 429's retry-after hint). SECURITY (see comboCooldownRetry.ts header): the
      // allow-list is the PRIMARY barrier and `maxWaitMs` only the SECOND one.
      // Hardcoding reason:"rate_limit" would drop the primary barrier and leave
      // only the ceiling — which does NOT cover a quota_exhausted lock carrying a
      // SHORT upstream retry-after. Model lockouts are recorded for all strategies,
      // so the real reason is always available.
      if (comboCooldownWaitEnabled && earliestRetryAfter) {
        const decision: ResolveComboCooldownDecisionResult = resolveComboCooldownWaitDecision({
          targets: orderedTargets,
          earliestRetryAfter,
          attempt: comboCooldownAttempt,
          budgetLeftMs: comboCooldownBudgetLeftMs,
          settings: resilienceSettings.comboCooldownWait,
          // Key each lookup on the TARGET's own model: quota-share combos are
          // single-model/multi-account (so this is identical to the previous
          // orderedTargets[0] behavior), but heterogeneous combos carry a
          // different model per target.
          lookupLock: (provider, connectionId, target) => {
            const rawModel = parseModel(target?.modelStr ?? "").model || "";
            if (!rawModel) return null;
            return getModelLockoutInfo(provider, connectionId, rawModel);
          },
          computeWaitMs: (retryAfter) => computeClosestRetryAfter(retryAfter).waitMs,
        });

        if (decision.wait) {
          log.info(
            "COMBO",
            `${strategy} cooldown wait: ${msg} — waiting ${Math.ceil(
              decision.waitMs / 1000
            )}s (reason=${decision.reason ?? "?"}) then retrying (attempt ${
              comboCooldownAttempt + 1
            }/${resilienceSettings.comboCooldownWait.maxAttempts})`
          );
          const completed = await waitForCooldownAwareRetry(decision.waitMs, signal);
          if (!completed) {
            log.info("COMBO", `${strategy} cooldown wait aborted by client disconnect`);
            return errorResponse(499, "Request aborted");
          }
          comboCooldownAttempt += 1;
          comboCooldownBudgetLeftMs = Math.max(0, comboCooldownBudgetLeftMs - decision.waitMs);
          return dispatchWithCooldownRetry();
        }
      }

      // Retry-after decoration is separate from the wait decision above: only
      // rate-limit-class final statuses may carry a `(reset after ...)` suffix
      // (see unavailableRetryGate.ts — do not stitch a peer target's window onto
      // a config-class status like 403/422).
      if (earliestRetryAfter && isRetryAfterEligibleStatus(status)) {
        const retryHuman = formatRetryAfter(toRetryAfterDisplayValue(earliestRetryAfter));
        log.warn("COMBO", `All models failed | ${msg} (${retryHuman})`);
        return unavailableResponse(status, msg, earliestRetryAfter, retryHuman, {
          usageLimit: limitsAreUsageLimits,
        });
      }

      // Silent-stop fix: bump the failure counter (pin clears on 3rd consecutive) and emit
      // `try-auto` recovery action via buildRecoveryHint so the OC plugin can show "→ Try
      // model: auto" instead of an opaque 5xx. We pass the upstream retry-after seconds to
      // the hint so the client can render a precise "wait Ns and retry" message.
      log.warn("COMBO", `All models failed | ${msg}`);
      const { pinClearedNow } = recordComboFailure(effectiveSessionId, combo.name);
      if (pinClearedNow) {
        log.info(
          "COMBO",
          `Auto-cleared session_model_history pin for combo "${combo.name}" after ${COMBO_FAILURE_THRESHOLD} consecutive failures to break the silent-stop loop`
        );
      }
      const retryAfterSeconds = undefined;
      return errorResponseWithComboDiagnostics(
        status,
        msg,
        buildComboDiag(lastError ?? "all_models_failed", retryAfterSeconds)
      );
    }

    // Final fallback — when the dispatch returned without crystallizing a status (rare).
    // Surface the recovery hint with a generic retry recommendation so the client at least
    // gets a non-opaque message instead of "Combo routing completed without an upstream response".
    recordComboFailure(effectiveSessionId, combo.name);
    return errorResponseWithComboDiagnostics(
      503,
      "Combo routing completed without an upstream response",
      buildNoUpstreamResponseDiagnostics(orderedTargets.length)
    );
  };

  // FASE 2.1: acquire the per-connection concurrency slot for the selected
  // quota-share target once, around the whole dispatch (including any
  // cooldown-aware re-dispatch), so concurrent requests to one subscription
  // account are serialized through the connection's max_concurrent ceiling. The
  // cap is read fresh from the selected connection; a null cap (no limit) or a
  // saturated queue is a no-op (fail-open). Released in the finally below.
  let quotaShareConcurrencyRelease: (() => void) | null = null;
  const qsConnectionId = orderedTargets[0]?.connectionId;
  if (quotaShareConcurrencyEnabled && qsConnectionId) {
    const qsCap = await lookupPositiveCap(qsConnectionId);
    quotaShareConcurrencyRelease = await acquireQuotaShareConcurrencySlot(
      orderedTargets[0],
      qsCap,
      {
        queueTimeoutMs: config.queueTimeoutMs ?? 30000,
        maxQueueSize: resolveComboQueueDepth(config),
        signal,
      },
      log
    );
  }

  try {
    return await dispatchWithCooldownRetry();
  } finally {
    quotaShareConcurrencyRelease?.();
    // Clean up candidate registry to prevent unbounded memory growth.
    _unregisterExecutionCandidates(_registeredExecutionKeys);
  }
}

/**
 * Handle round-robin combo: each request goes to the next model in circular order.
 * Uses semaphore-based concurrency control with queue + rate-limit awareness.
 *
 * Flow:
 * 1. Pick target model via atomic counter (counter % models.length)
 * 2. Acquire semaphore slot (may queue if at max concurrency)
 * 3. Send request to target model
 * 4. On 429 → mark model rate-limited, try next model in rotation
 * 5. On semaphore timeout → fallback to next available model
 */
async function handleRoundRobinCombo({
  body,
  combo,
  handleSingleModel,
  isModelAvailable,
  log,
  settings,
  allCombos,
  signal,
  priority = null,
  conversationKey = null,
  clientKey = null,
}: HandleRoundRobinOptions): Promise<Response> {
  const config = settings
    ? resolveComboConfig(combo, settings)
    : { ...getDefaultComboConfig(), ...(combo.config || {}) };
  const concurrency = config.concurrencyPerModel ?? 3;
  // The count per account adapts between concurrencyPerModel and this (combo/adaptiveSlots.ts);
  // an explicit concurrencyPerModel without a ceiling of its own stays the most.
  const concurrencyCeiling = resolveConcurrencyCeiling(combo, settings, config);
  // Honor each target connection's own maxConcurrent ceiling (cached per dispatch)
  // so a low-concurrency subscription account is not flooded: that number stays fixed.
  // 0 means the connection has none, and the account's count adapts.
  const resolveConnectionCap = makeConnectionConcurrencyResolver(0);
  // The wait budget: how long a request may wait in the combo's fair queue in all.
  const queueTimeout = config.queueTimeoutMs ?? RR_WAIT_BUDGET_MS;
  const maxRetries = config.maxRetries ?? 1;
  const retryDelayMs = resolveDelayMs(config.retryDelayMs, 2000);
  const fallbackDelayMs = resolveDelayMs(config.fallbackDelayMs, 0);
  const reasoningTokenBufferEnabled = config.reasoningTokenBufferEnabled !== false;

  const resilienceSettings: ResilienceSettings = settings
    ? resolveResilienceSettings(settings)
    : resolveResilienceSettings(null);

  // Expand provider-wildcard steps before resolving targets.
  const rrExpandedCombo = await expandProviderWildcardsInCombo(combo);
  const rrExpandedAllCombos = allCombos
    ? Array.isArray(allCombos)
      ? await expandProviderWildcardsInCollection(allCombos as ComboLike[])
      : {
          ...allCombos,
          combos: await expandProviderWildcardsInCollection(
            ((allCombos as { combos?: ComboLike[] }).combos || []) as ComboLike[]
          ),
        }
    : allCombos;

  const orderedTargets = resolveComboTargets(
    rrExpandedCombo,
    rrExpandedAllCombos,
    clampComboDepth(config.maxComboDepth)
  );
  const tagFilteredTargets = await applyRequestTagRouting(orderedTargets, body, log);
  const evalRankedTargets = orderTargetsByEvalScores(tagFilteredTargets, config.evalRouting, log);
  const knownContextOverflow = getKnownContextOverflow(evalRankedTargets, body);
  if (knownContextOverflow) {
    return buildContextOverflowResponse(knownContextOverflow, evalRankedTargets, log);
  }
  // Align with the main/auto paths: combo config OR top-level settings.
  const rrCompatFailOpen =
    (config as { compatFilterFailOpen?: unknown }).compatFilterFailOpen === true ||
    (settings as { compatFilterFailOpen?: unknown } | null | undefined)?.compatFilterFailOpen ===
      true;
  let filteredTargets = filterTargetsByRequestCompatibility(
    evalRankedTargets,
    body,
    log,
    "Context-aware round-robin fallback",
    { failOpen: rrCompatFailOpen }
  );
  // Keep the targets the compat pre-filter rejected so they can serve as a
  // last-resort fallback tier. The pre-filter drops request-incompatible targets
  // BEFORE availability is known; if every compat-kept target then turns out to be
  // runtime-unavailable, we must reconsider these before returning 503, instead of
  // permanently dropping a compat-rejected-but-healthy provider.
  const compatRejectedTargets = computeCompatRejectedTargets(
    evalRankedTargets,
    filteredTargets,
    body
  );
  let modelCount = filteredTargets.length;
  if (modelCount === 0) {
    const exhaustion = describeCapabilityFilterExhaustion(
      evalRankedTargets,
      body,
      rrExpandedCombo?.name || combo?.name
    );
    if (exhaustion) {
      return errorResponseWithComboDiagnostics(
        400,
        exhaustion.message,
        {
          poolSize: evalRankedTargets.length,
          attempted: 0,
          excluded: exhaustion.excluded,
          attemptOrder: [],
          terminalReason: exhaustion.terminalReason,
        },
        { code: "capability_mismatch", type: "invalid_request_error" }
      );
    }
    return comboModelNotFoundResponse("Round-robin combo has no executable targets");
  }

  scheduleShadowRouting(
    combo,
    config,
    body,
    resolveShadowTargets(combo, config, allCombos),
    handleSingleModel,
    isModelAvailable,
    "round-robin",
    log
  );

  // A step that names no account stands for every active account of its provider: it becomes
  // one target per account on each request, so an account added later is used without a step
  // of its own, and a conversation is pinned to its account as with hand-made pinned steps.
  // Done before the rotation picks its start, so the rotation goes round the accounts.
  if (filteredTargets.some((t) => !t.connectionId)) {
    filteredTargets = await expandPromptCacheAffinityTargets(filteredTargets);
    modelCount = filteredTargets.length;
  }

  // Sticky batch size at the combo level. A per-combo `stickyRoundRobinLimit` (in
  // combo.config, resolved through the cascade) overrides the global setting so one
  // combo can batch differently from the default. When the per-combo value is unset,
  // fall back to the global `stickyRoundRobinLimit` so the existing knob still controls
  // sticky batching for both account fallback and combo targets. Values <= 1 preserve
  // the historical one-request-per-target rotation.
  const perComboStickyLimit = (config as Record<string, unknown>).stickyRoundRobinLimit;
  const stickyLimit = resolveComboStickyRoundRobinLimit(
    perComboStickyLimit,
    settings as Record<string, unknown> | null
  );
  const stickyRoundRobinEnabled = stickyLimit > 1;
  // Exhaustion-aware sticky: if the currently sticky target is no longer
  // available (circuit breaker OPEN, provider cooldown, model lockout, or
  // isModelAvailable returns false), clear the sticky record so the rotation
  // starts at the counter position instead of probing a dead target.
  if (stickyRoundRobinEnabled) {
    const sticky = rrStickyTargets.get(combo.name);
    if (sticky) {
      const stickyTarget = filteredTargets.find(
        (target) => target.executionKey === sticky.executionKey
      );
      if (stickyTarget) {
        const rawModel = parseModel(stickyTarget.modelStr).model || stickyTarget.modelStr;
        const stickyAvailable =
          (!stickyTarget.provider ||
            getCircuitBreaker(stickyTarget.provider).getStatus().state !== "OPEN") &&
          !(
            resilienceSettings.providerCooldown.enabled &&
            Boolean(stickyTarget.provider && stickyTarget.provider !== "unknown") &&
            isProviderInCooldown(
              stickyTarget.provider,
              stickyTarget.connectionId ?? undefined,
              resilienceSettings
            )
          ) &&
          !(
            stickyTarget.provider &&
            rawModel &&
            isModelLocked(stickyTarget.provider, stickyTarget.connectionId || "", rawModel)
          ) &&
          (isModelAvailable ? await isModelAvailable(stickyTarget.modelStr, stickyTarget) : true);
        if (!stickyAvailable) {
          log.info(
            "COMBO-RR",
            `Clearing stale sticky target ${stickyTarget.modelStr} — unavailable`
          );
          rrStickyTargets.delete(combo.name);
        }
      }
    }
  }
  if (
    !rrCounters.has(combo.name) &&
    !rrStickyTargets.has(combo.name) &&
    rrCounters.size >= MAX_RR_COUNTERS
  ) {
    const oldest = rrCounters.keys().next().value;
    if (oldest !== undefined) {
      rrCounters.delete(oldest);
      rrStickyTargets.delete(oldest);
    }
  }
  // Ensure rrCounters has an entry for this combo so the eviction logic above
  // applies to both maps even when sticky round-robin is enabled (in which
  // case rrCounters isn't incremented per request).
  if (!rrCounters.has(combo.name)) {
    rrCounters.set(combo.name, 0);
  }
  const { startIndex, counter } = getStickyRoundRobinStartIndex(
    combo.name,
    filteredTargets,
    stickyLimit
  );
  if (!stickyRoundRobinEnabled) {
    rrCounters.set(combo.name, counter + 1);
  }

  // Per-conversation session stickiness for round-robin. weighted/priority honor a
  // sticky connection via applySessionStickiness, but this RR handler returns before that
  // call — so sessionless RR combos rotated every turn, busting the upstream prompt-cache.
  // Reuse the SAME mechanism: start the rotation at the conversation's sticky connection
  // (the loop still falls through to the other targets on failure → failover preserved).
  // Honor the session-stickiness opt-out here too, otherwise round-robin would
  // still pin the conversation even when the flag is set. Per-combo `config` overrides
  // the global `settings.disableSessionStickiness` fallback (default false).
  const disableSessionStickiness = resolveDisableSessionStickiness(
    config as Record<string, unknown> | null | undefined,
    settings as Record<string, unknown> | null | undefined
  );
  const rrAffinityEnabled = settings?.promptCacheAffinityEnabled !== false;
  const _rrSessionSticky = disableSessionStickiness
    ? ({ targets: filteredTargets, messageHash: null, stuck: false } as const)
    : await applySessionStickiness(
        filteredTargets,
        // Normalize both wire shapes (.messages / Responses-API .input) so RR
        // stickiness engages on the /v1/responses surface, not just Chat Completions.
        normalizeStickinessMessages(body as { messages?: unknown; input?: unknown }),
        // A Responses turn that sends only its new input belongs to the answer it names: it
        // follows that answer's account, and is placed anew only when the answer is not known.
        // Otherwise a session the client names itself (its session header) is the key.
        previousResponseKey(body) ?? conversationKey
      );
  const rrAffinity = applyPromptCacheAffinity(filteredTargets, body, rrAffinityEnabled);
  if (rrAffinity.applied) {
    const stickyFirst = _rrSessionSticky.stuck ? _rrSessionSticky.targets[0] : null;
    filteredTargets = stickyFirst
      ? [stickyFirst, ...rrAffinity.targets.filter((target) => target !== stickyFirst)]
      : rrAffinity.targets;
    log.debug?.("COMBO-RR", "Prompt-cache affinity applied", {
      source: rrAffinity.source,
      fingerprint: rrAffinity.fingerprint,
      targetCount: filteredTargets.length,
    });
  }
  let rrStartIndex = startIndex;
  if (rrAffinity.applied) {
    rrStartIndex = 0;
  }
  if (_rrSessionSticky.stuck) {
    const stickyIdx = filteredTargets.findIndex(
      (t) => t.connectionId === _rrSessionSticky.targets[0]?.connectionId
    );
    if (stickyIdx >= 0) rrStartIndex = stickyIdx;
  }

  // A turn without a pinned account (a new conversation, or one whose pin ran out; no cache key
  // of the client's own) starts on the least busy usable account, and among equally busy ones on
  // the one used least recently. Its later turns stay pinned to that account by the session
  // stickiness above. A conversation whose pin ran out has no prompt cache left anywhere either.
  let newConversationOrder: number[] | null = null;
  // A large request (by its JSON size, at Claude 5.x's 2.5 characters a token,
  // config/claudeTokens.ts): new large conversations spread over the accounts, and every large
  // one is counted on the account it runs on.
  let largeRequest = false;
  try {
    largeRequest = jsonLength(body) >= LARGE_REQUEST_TOKENS * 2.5;
  } catch {
    largeRequest = false;
  }
  if (
    modelCount > 1 &&
    !_rrSessionSticky.stuck &&
    // Without a conversation key no pin is recorded, and the next turn would land elsewhere.
    !!_rrSessionSticky.messageHash &&
    rrAffinity.source !== "explicit"
  ) {
    const limited = await readLimitedConnectionIds(filteredTargets.map((t) => t.provider));
    newConversationOrder = rankStartCandidates(
      filteredTargets.map((t) => {
        const key = `combo:${combo.name}:${t.executionKey}`;
        const usable =
          !semaphore.isPaused(key) &&
          !(t.connectionId && limited.has(t.connectionId)) &&
          shortLockEndsAt(t.provider, t.connectionId, parseModel(t.modelStr).model || "") ===
            null &&
          !(
            resilienceSettings.providerCooldown.enabled &&
            Boolean(t.provider && t.provider !== "unknown") &&
            isProviderInCooldown(
              t.provider,
              t.connectionId as string | undefined,
              resilienceSettings
            )
          );
        return { key, usable };
      }),
      largeRequest
    );
  }

  const clientRequestedStream = body?.stream === true;
  const startTime = Date.now();
  let lastError: string | null = null;
  let lastStatus: number | null = null;
  // The first step answer that was a refusal with no output: sent when no step answers.
  let refusedAnswer: Response | null = null;
  let earliestRetryAfter: ComboRetryAfter | null = null;
  // Why targets were skipped without a request, for the answer when none could be asked.
  let rrSkipTally = newComboSkipTally();
  const stepStatuses: number[] = [];
  let limitsAreUsageLimits = true;
  let globalAttempts = 0;
  // Targets skipped ahead of the first one because they cannot see count as fallbacks.
  let fallbackCount = countVisionSkippedAhead(evalRankedTargets, filteredTargets, body);
  let recordedAttempts = 0;

  // Per-request in-memory set of providers whose quota is fully exhausted.
  // When a target returns a quota-exhausted 429, remaining targets from the same
  // provider are skipped to avoid the cascade through N same-provider targets.
  const exhaustedProviders = new Set<string>();
  const exhaustedConnections = new Set<string>();
  const transientRateLimitedProviders = new Set<string>();

  // Try each model starting from the round-robin target. A target whose slots are all taken
  // is not waited on alone: it is set aside, the others are tried, and when nothing else is
  // left the request waits in the combo's one fair queue for the first slot that frees on
  // any of the busy targets, up to the wait budget.
  const visitOrder: number[] =
    newConversationOrder ??
    Array.from({ length: modelCount }, (_, i) => (rrStartIndex + i) % modelCount);
  const firstVisitOrder = [...visitOrder];
  const busyTargets = new Map<number, { key: string; max: number }>();
  // Accounts of this round set aside without a wait in the fair queue, for the busy text: at
  // their own limit until a known time, or (until null) not able to take this request now.
  const setAside = new Map<number, { key: string; until: number | null }>();
  let grantedSlot: SlotGrant | null = null;
  // The one wait budget of this request: every wait below ends inside it.
  const waitDeadlineMs = startTime + queueTimeout;
  // Whose request this is, for the turns of the fair queue: its API key, and its conversation
  // (the session the client names, the answer a Responses turn follows, or its first message).
  let waitClient: WaitClient | null = null;
  const whoWaits = (): WaitClient =>
    (waitClient ??= {
      key: clientKey,
      conversation:
        conversationKey ??
        previousResponseKey(body) ??
        deriveMessageHash(normalizeStickinessMessages(body as { messages?: unknown })),
    });
  // The pinned account's index, while this turn may still wait for it.
  const pinnedIndex = _rrSessionSticky.stuck
    ? filteredTargets.findIndex(
        (t) => !!t.connectionId && t.connectionId === _rrSessionSticky.targets[0]?.connectionId
      )
    : -1;
  const pinnedAccount = maskAccount(filteredTargets[pinnedIndex]?.connectionId);
  // This round: when each target that was refused or skipped for a short limit can be asked
  // again; anything else that ended a target (an error, a used-up quota) makes it "other".
  const usableAgainAt: number[] = [];
  let roundEndedOtherwise = false;
  // Per account (target index) of this request: how often it refused for a rate, the wait
  // before it may be asked again (doubling), when that is, and when its own reset is.
  const rateRefusals = new Map<
    number,
    { asks: number; waitMs: number; nextAt: number; resetAt: number }
  >();
  // The attempt cap was reached while every answer was a rate limit: the 429 is the answer.
  let capReached = false;
  // Every time an account of this request was refused or skipped for a rate (a 429, a short
  // lock, a paused slot, the pace learned from its refusals): when it can be asked again. Any
  // one of them makes the answer a 429 when no account answered, never the 503 for accounts
  // switched off or used up.
  const rateEnds: number[] = [];
  const cooldownForWaits = {
    enabled: resilienceSettings.providerCooldown.enabled,
    settings: resilienceSettings,
  };
  let offset = -1;
  try {
    while (true) {
      // A slot handed to a target that a pre-check then skipped goes back at once.
      if (grantedSlot) {
        grantedSlot.release();
        grantedSlot = null;
      }
      if (visitOrder.length === 0) {
        if (busyTargets.size === 0) {
          // Every account was refused or skipped for a short limit: wait for the first one that
          // comes back when that is inside the budget, holding no slot, then run the round again.
          const nextAt =
            !roundEndedOtherwise && usableAgainAt.length > 0 ? Math.min(...usableAgainAt) : null;
          if (nextAt === null || capReached) break;
          // The round is run again only while another whole round fits under the attempt cap.
          if (globalAttempts + modelCount * (maxRetries + 1) > MAX_GLOBAL_ATTEMPTS) break;
          const waitMs = Math.max(250, nextAt - Date.now() + 50);
          if (Date.now() + waitMs > waitDeadlineMs) break;
          log.info(
            "COMBO-RR",
            `Every account of ${combo.name} is cooling down: waiting ${seconds(waitMs)}s for the first one`
          );
          const waitedAt = Date.now();
          if (!(await waitUnlessLeft(waitMs, signal))) {
            log.info("COMBO-RR", "Client disconnected while every account was cooling down");
            return errorResponse(499, "Client disconnected");
          }
          log.info(
            "COMBO-RR",
            `Waited ${seconds(Date.now() - waitedAt)}s for the accounts of ${combo.name} to cool down; asking again`
          );
          // A new round: its own skips and resets (the last answer stays until a new one comes).
          usableAgainAt.length = 0;
          setAside.clear();
          roundEndedOtherwise = false;
          earliestRetryAfter = null;
          rrSkipTally = newComboSkipTally();
          visitOrder.push(...firstVisitOrder);
          offset = -1;
          continue;
        }
        const keys = [...busyTargets.values()];
        // Said in the log so a slow answer is not taken for a slow provider.
        const slotWaitFrom = Date.now();
        log.info(
          "COMBO-RR",
          `All ${keys.reduce((sum, k) => sum + k.max, 0)} slots of ${combo.name} are in use: waiting up to ${seconds(waitDeadlineMs - slotWaitFrom)}s for the first that frees`
        );
        const waited = await waitForSlot(combo.name, keys, {
          priority: parseRequestPriority(priority),
          deadlineMs: waitDeadlineMs,
          signal,
          client: whoWaits(),
        });
        if (!waited.granted) {
          if (waited.reason === "aborted") {
            log.info("COMBO-RR", "Client disconnected while waiting for a slot — not sent");
            return errorResponse(499, "Client disconnected");
          }
          const busySlots = keys.reduce((sum, k) => sum + slotsNow(k.key, k.max), 0);
          const waiting = waitingCount(combo.name) + 1;
          const retryAfterSec = estimateRetryAfterSeconds(combo.name, waited.position, busySlots);
          log.warn(
            "COMBO-RR",
            `Gateway busy: no slot of combo ${combo.name} freed within ${queueTimeout}ms`
          );
          if (recordedAttempts === 0) {
            recordComboRequest(combo.name, null, {
              success: false,
              latencyMs: Date.now() - startTime,
              fallbackCount,
              strategy: "round-robin",
            });
          }
          // What holds the slots now: requests in flight, or a pause after a rate limit.
          const nowMs = Date.now();
          let inUse = 0;
          let paused = 0;
          let pausedForMs: number | null = null;
          for (const k of keys) {
            const max = slotsNow(k.key, k.max);
            const until = semaphore.pausedUntil(k.key);
            const running = Math.min(max, semaphore.runningCount(k.key));
            inUse += running;
            if (until !== null && until > nowMs) {
              paused += max - running;
              pausedForMs = Math.max(pausedForMs ?? 0, until - nowMs);
            }
          }
          // The accounts set aside count too, with why: "6 slots" beside a combo of 9 said
          // nothing about the other 3.
          let limited = 0;
          let limitedAccounts = 0;
          let limitedUntil: number | null = null;
          let out = 0;
          let outAccounts = 0;
          for (const [index, aside] of setAside) {
            if (busyTargets.has(index)) continue;
            const asideTarget = filteredTargets[index];
            const connectionId = asideTarget?.connectionId ?? null;
            const ownCap = await resolveConnectionCap(connectionId);
            const max = ownCap > 0 ? ownCap : slotsNow(aside.key, concurrency);
            // A used-up account the request skipped: the end of its model lock, or the end stored
            // for the account, when it has one.
            // A model lock that ends later wins over a short slot pause: right after a usage
            // limit the account is set aside for its pause, but it is at its limit until the lock.
            let until = aside.until;
            const conn = connectionId
              ? await getCachedProviderConnectionById(connectionId).catch(() => null)
              : null;
            if (connectionId && asideTarget) {
              // A custom node keeps the lock under its node id (the account's provider), not
              // under the prefix of the model string.
              const rawModel = parseModel(asideTarget.modelStr).model || asideTarget.modelStr;
              for (const provider of new Set([asideTarget.provider, conn?.provider])) {
                if (!provider) continue;
                const lock = getModelLockoutInfo(String(provider), connectionId, rawModel);
                if (lock && lock.remainingMs > 0) {
                  until = Math.max(until ?? 0, nowMs + lock.remainingMs);
                  break;
                }
              }
            }
            {
              const at = Date.parse(String(conn?.rateLimitedUntil ?? ""));
              if (Number.isFinite(at) && at > nowMs) until = Math.max(until ?? 0, at);
            }
            if (until !== null) {
              limited += max;
              limitedAccounts++;
              limitedUntil = Math.min(limitedUntil ?? Infinity, until);
            } else {
              out += max;
              outAccounts++;
            }
          }
          return busyResponse(
            combo.name,
            busySlots + limited + out,
            waiting,
            retryAfterSec,
            nowMs - startTime,
            {
              inUse,
              paused,
              pausedForMs,
              limited,
              limitedAccounts,
              limitedForMs: limitedUntil === null ? null : Math.max(0, limitedUntil - nowMs),
              out,
              outAccounts,
            }
          );
        }
        const grantedKey = waited.granted.key;
        const grantedIndex = [...busyTargets.entries()].find(([, k]) => k.key === grantedKey)?.[0];
        if (grantedIndex === undefined) {
          waited.granted.release();
          continue;
        }
        log.info(
          "COMBO-RR",
          `Waited ${seconds(Date.now() - slotWaitFrom)}s for a slot of ${combo.name}: got one on account ${maskAccount(filteredTargets[grantedIndex]?.connectionId)}`
        );
        busyTargets.delete(grantedIndex);
        setAside.delete(grantedIndex);
        grantedSlot = waited.granted;
        visitOrder.push(grantedIndex);
      }
      const modelIndex = visitOrder.shift() as number;
      offset++;
      const target = filteredTargets[modelIndex];
      const modelStr = target.modelStr;
      const provider = target.provider;
      const profile = await getRuntimeProviderProfile(provider);
      const semaphoreKey = `combo:${combo.name}:${target.executionKey}`;
      const allowRateLimitedConnection =
        Boolean(provider && provider !== "unknown") && transientRateLimitedProviders.has(provider);
      const targetForAttempt = allowRateLimitedConnection
        ? { ...target, allowRateLimitedConnection: true }
        : target;

      // An account that refused this request for a rate is not asked again before its wait
      // ends, and not at all after its last allowed ask.
      const refusedBefore = rateRefusals.get(modelIndex);
      if (refusedBefore && refusedBefore.nextAt > Date.now()) {
        if (Number.isFinite(refusedBefore.nextAt)) usableAgainAt.push(refusedBefore.nextAt);
        rateEnds.push(refusedBefore.resetAt);
        setAside.set(modelIndex, { key: semaphoreKey, until: refusedBefore.resetAt });
        noteCoolingSkip(rrSkipTally, refusedBefore.resetAt - Date.now());
        if (offset > 0) fallbackCount++;
        continue;
      }

      // Pre-check availability
      if (isModelAvailable) {
        const available = await isModelAvailable(modelStr, targetForAttempt);
        if (!available) {
          const rawModel = parseModel(modelStr).model || modelStr;
          // A turn of a known conversation that arrives while its own account cools down from a
          // short rate limit waits for it (the prompt cache is there), then checks again.
          const lockEndsAt =
            modelIndex === pinnedIndex
              ? shortLockEndsAt(provider, target.connectionId, rawModel)
              : null;
          const now = Date.now();
          if (
            lockEndsAt !== null &&
            lockEndsAt - now <= PINNED_STAY_MAX_MS &&
            lockEndsAt + 50 <= waitDeadlineMs
          ) {
            const waitMs = Math.max(100, lockEndsAt - now + 50);
            log.info(
              "COMBO-RR",
              `Waiting ${seconds(waitMs)}s for account ${pinnedAccount} of the conversation: cooling down after a rate limit`
            );
            if (!(await waitUnlessLeft(waitMs, signal))) {
              log.info("COMBO-RR", "Client disconnected while waiting for its account");
              return errorResponse(499, "Client disconnected");
            }
            log.info(
              "COMBO-RR",
              `Waited ${seconds(Date.now() - now)}s for account ${pinnedAccount}; checking it again`
            );
            visitOrder.unshift(modelIndex);
            offset--;
            continue;
          }
          const againAt = targetUsableAt({
            provider,
            connectionId: target.connectionId,
            rawModel,
            slotKey: semaphoreKey,
            providerCooldown: cooldownForWaits,
          });
          // A skip with a known end is a cooling skip (a short rate-limit lock): the answer
          // must not call such an account used up or switched off.
          if (againAt !== null && againAt > now) {
            usableAgainAt.push(againAt);
            rateEnds.push(againAt);
            noteCoolingSkip(rrSkipTally, againAt - now);
          } else {
            roundEndedOtherwise = true;
            noteOtherSkip(rrSkipTally);
          }
          setAside.set(modelIndex, {
            key: semaphoreKey,
            until: againAt !== null && againAt > now ? againAt : null,
          });
          log.debug?.(
            "COMBO-RR",
            `Skipping ${modelStr} — no credentials available or model excluded`
          );
          if (offset > 0) fallbackCount++;
          continue;
        }
      }

      if (
        resilienceSettings.providerCooldown.enabled &&
        Boolean(provider && provider !== "unknown") &&
        isProviderInCooldown(
          provider,
          target.connectionId as string | undefined,
          resilienceSettings
        )
      ) {
        noteCoolingSkip(
          rrSkipTally,
          getRemainingCooldownMs(
            provider,
            target.connectionId as string | undefined,
            resilienceSettings
          )
        );
        log.info("COMBO-RR", `Skipping ${modelStr} — provider ${provider} in global cooldown`);
        const againAt = targetUsableAt({
          provider,
          connectionId: target.connectionId,
          rawModel: parseModel(modelStr).model || modelStr,
          slotKey: semaphoreKey,
          providerCooldown: cooldownForWaits,
        });
        if (againAt !== null && againAt > Date.now()) usableAgainAt.push(againAt);
        else roundEndedOtherwise = true;
        setAside.set(modelIndex, {
          key: semaphoreKey,
          until: againAt !== null && againAt > Date.now() ? againAt : null,
        });
        if (offset > 0) fallbackCount++;
        continue;
      }

      // Skip targets already known-exhausted this request (shared predicate).
      const exhaustedSkip = getExhaustedTargetSkipReason(
        target,
        exhaustedProviders,
        exhaustedConnections
      );
      if (exhaustedSkip) {
        noteOtherSkip(rrSkipTally);
        log.info("COMBO-RR", exhaustedSkip);
        roundEndedOtherwise = true;
        setAside.set(modelIndex, { key: semaphoreKey, until: null });
        if (offset > 0) fallbackCount++;
        continue;
      }

      // Acquire semaphore slot (may wait in queue). Honor the connection's own
      // maxConcurrent cap when set; else fall back to the combo-level concurrency.
      const ownCap = await resolveConnectionCap(target.connectionId);
      const targetConcurrency =
        ownCap > 0
          ? slotLimit(semaphoreKey, ownCap, ownCap)
          : slotLimit(semaphoreKey, concurrency, concurrencyCeiling);
      noteSlotOwner(semaphoreKey, target.connectionId, targetConcurrency);
      let release: () => void;
      if (grantedSlot && grantedSlot.key === semaphoreKey) {
        release = grantedSlot.release;
        grantedSlot = null;
      } else {
        let taken = semaphore.tryAcquire(semaphoreKey, targetConcurrency);
        // Full while requests wait, and no rate limit for a spell: one more at once.
        if (
          !taken &&
          growWhileWaiting(
            semaphoreKey,
            semaphore.runningCount(semaphoreKey),
            semaphore.isPaused(semaphoreKey)
          )
        ) {
          const grown = slotsNow(semaphoreKey, targetConcurrency);
          log.info(
            "COMBO-RR",
            `Account ${maskAccount(target.connectionId)} of ${combo.name}: ${grown} requests at once now`
          );
          taken = semaphore.tryAcquire(semaphoreKey, grown);
        }
        // A turn of a known conversation first waits for a slot of its own account, so the
        // prompt cache that account holds is used: a slot frees within one first frame, and a
        // move costs a cold send. When that account stays full past PINNED_WAIT_MAX_MS (or the
        // budget), the turn goes on to the other accounts and the combo's fair queue.
        if (!taken && modelIndex === pinnedIndex && offset === 0) {
          const pinnedDeadlineMs = Math.min(waitDeadlineMs, Date.now() + PINNED_WAIT_MAX_MS);
          const waitedFrom = Date.now();
          log.info(
            "COMBO-RR",
            `Waiting up to ${seconds(pinnedDeadlineMs - waitedFrom)}s for a slot of account ${pinnedAccount} of the conversation: all ${targetConcurrency} in use`
          );
          const waitedPinned = await waitForSlot(
            combo.name,
            [{ key: semaphoreKey, max: targetConcurrency }],
            {
              priority: parseRequestPriority(priority),
              deadlineMs: pinnedDeadlineMs,
              signal,
              client: whoWaits(),
            }
          );
          if (waitedPinned.granted) {
            taken = waitedPinned.granted.release;
          } else if (waitedPinned.reason === "aborted") {
            log.info("COMBO-RR", "Client disconnected while waiting for a slot — not sent");
            return errorResponse(499, "Client disconnected");
          }
          log.info(
            "COMBO-RR",
            `Waited ${seconds(Date.now() - waitedFrom)}s for a slot of account ${pinnedAccount}: ${taken ? "got one" : "still full, trying the others"}`
          );
        }
        if (!taken) {
          log.debug?.("COMBO-RR", `All slots of ${modelStr} are in use; trying the others first`);
          busyTargets.set(modelIndex, { key: semaphoreKey, max: targetConcurrency });
          setAside.delete(modelIndex);
          offset--;
          continue;
        }
        release = taken;
      }
      const slotTakenAt = Date.now();
      recordSlotUse(semaphoreKey);
      const endLarge = largeRequest ? noteLargeStart(semaphoreKey) : null;
      // A slot of this account again after this request gave its own back for a wait: ahead of
      // the requests that came later. "aborted" when the client left, null when none came free
      // inside the budget.
      const takeSlotAgain = async (): Promise<(() => void) | "aborted" | null> => {
        const again = semaphore.tryAcquire(semaphoreKey, slotsNow(semaphoreKey, targetConcurrency));
        if (again) return again;
        const waitedSlot = await waitForSlot(
          combo.name,
          [{ key: semaphoreKey, max: targetConcurrency }],
          {
            priority: parseRequestPriority(priority),
            deadlineMs: waitDeadlineMs,
            signal,
            resume: true,
            client: whoWaits(),
          }
        );
        if (waitedSlot.reason === "aborted") return "aborted";
        return waitedSlot.granted?.release ?? null;
      };

      // Retry loop within this model
      let waitedForReset = false;
      try {
        for (let retry = 0; retry <= maxRetries; retry++) {
          // A client that left is not asked for again: no retry, no next account.
          if (signal?.aborted) {
            log.info("COMBO-RR", `Client disconnected — not sent to ${modelStr}`);
            return errorResponse(499, "Client disconnected");
          }
          globalAttempts++;
          if (globalAttempts > MAX_GLOBAL_ATTEMPTS) {
            log.warn(
              "COMBO-RR",
              `Maximum combo attempts (${MAX_GLOBAL_ATTEMPTS}) exceeded. Terminating loop to prevent runaway requests.`
            );
            // Every account refused for a rate: the client hears that 429, not a 503.
            if (rateRefusals.size > 0 && !roundEndedOtherwise) {
              capReached = true;
              visitOrder.length = 0;
              busyTargets.clear();
              break;
            }
            return errorResponse(503, "Maximum combo retry limit reached");
          }
          if (retry > 0 && !waitedForReset) {
            log.info(
              "COMBO-RR",
              `Retrying ${modelStr} in ${retryDelayMs}ms (attempt ${retry + 1}/${maxRetries + 1})`
            );
            if (!(await waitUnlessLeft(retryDelayMs, signal))) {
              log.info("COMBO-RR", "Client disconnected during retry delay — aborting");
              return errorResponse(499, "Client disconnected");
            }
          }
          waitedForReset = false;

          // What this account took before its last rate refusal is not passed: a request that
          // would go over it waits for the window to move on (a pinned turn in place, when that is
          // near; any other is asked elsewhere first, or when the round is run again).
          const paceMs = paceWaitMs(semaphoreKey);
          if (paceMs > 0) {
            globalAttempts--;
            const now = Date.now();
            if (
              modelIndex === pinnedIndex &&
              paceMs <= PINNED_STAY_MAX_MS &&
              now + paceMs <= waitDeadlineMs
            ) {
              log.info(
                "COMBO-RR",
                `Waiting ${seconds(paceMs)}s for account ${pinnedAccount} of the conversation: it takes no more requests in this window`
              );
              release();
              release = () => {};
              if (!(await waitUnlessLeft(paceMs, signal))) {
                log.info("COMBO-RR", "Client disconnected while waiting for its account");
                return errorResponse(499, "Client disconnected");
              }
              const again = await takeSlotAgain();
              if (again === "aborted") return errorResponse(499, "Client disconnected");
              if (again) {
                release = again;
                retry--;
                waitedForReset = true;
                continue;
              }
              usableAgainAt.push(Date.now() + 250);
              rateEnds.push(Date.now() + 250);
              break;
            }
            usableAgainAt.push(now + paceMs);
            rateEnds.push(now + paceMs);
            noteCoolingSkip(rrSkipTally, paceMs);
            setAside.set(modelIndex, { key: semaphoreKey, until: now + paceMs });
            if (offset > 0) fallbackCount++;
            break;
          }
          noteStart(semaphoreKey);

          log.info(
            "COMBO-RR",
            `[RR #${counter}] → ${modelStr}${offset > 0 ? ` (fallback +${offset})` : ""}${retry > 0 ? ` (retry ${retry})` : ""}`
          );

          // Reasoning models can spend the whole output budget on
          // reasoning. Apply any safe buffer to a per-attempt copy so round-robin
          // retries never compound across models.
          // UNCONDITIONAL — copying only when the buffer changed max_tokens left every
          // other attempt sharing the caller's object, leaking chatCore's `body.model` forward.
          let attemptBody = { ...(body as Record<string, unknown>) } as typeof body;
          {
            const bodyRecord = attemptBody as Record<string, unknown>;
            const currentMaxTokens = toPositiveInteger(bodyRecord.max_tokens);
            const bufferedMaxTokens = resolveReasoningBufferedMaxTokens(
              modelStr,
              bodyRecord.max_tokens,
              { enabled: reasoningTokenBufferEnabled }
            );
            if (
              currentMaxTokens !== null &&
              bufferedMaxTokens !== null &&
              bufferedMaxTokens !== currentMaxTokens
            ) {
              // Safe to write in place: bodyRecord is the per-attempt copy above, not the caller's.
              bodyRecord.max_tokens = bufferedMaxTokens;
              log.debug?.(
                "COMBO-RR",
                `Reasoning model ${modelStr}: adjusted max_tokens ${currentMaxTokens} -> ${bufferedMaxTokens}`
              );
            }
          }

          const result = await runAsAnswerFallback(
            offset > 0 ? { fallback: "combo-step", attempts: offset } : null,
            () =>
              handleSingleModel(attemptBody, modelStr, {
                ...targetForAttempt,
                effectiveComboStrategy: "round-robin",
                failoverBeforeRetry: config.failoverBeforeRetry,
              })
          );

          // Success — validate response quality before returning
          if (result.ok) {
            let rrClone: Response;
            try {
              rrClone = result.clone();
            } catch {
              rrClone = result;
            }
            const quality = await validateResponseQuality(
              rrClone,
              clientRequestedStream,
              log,
              config.responseValidation,
              { holdReasoning: comboStepHoldsReasoning(target.provider, visitOrder.length > 0) }
            );
            releaseQualityClone(rrClone, result, quality);
            if (!quality.valid) {
              releaseRejectedQualityResponse(rrClone, result);
              if (quality.refused && quality.refusedBody !== undefined && !refusedAnswer) {
                refusedAnswer = new Response(quality.refusedBody, {
                  status: result.status,
                  headers: result.headers,
                });
              }
              log.warn(
                "COMBO-RR",
                `${modelStr} returned 200 but failed quality check: ${quality.reason}`
              );
              // Same rationale as handleComboChat's quality-fail branch —
              // a quality-rejected 200 never marks the connection row unhealthy,
              // so release the sticky pin here rather than on the next turn.
              {
                const rrSelectedConnectionId =
                  result.headers?.get("X-TRouteAI-Selected-Connection-Id") ||
                  result.headers?.get("x-trouteai-selected-connection-id") ||
                  undefined;
                releaseStickyPinOnFailure(
                  _rrSessionSticky.messageHash,
                  rrSelectedConnectionId || target.connectionId
                );
              }
              recordComboRequest(combo.name, modelStr, {
                success: false,
                latencyMs: Date.now() - startTime,
                fallbackCount,
                strategy: "round-robin",
                target: toRecordedTarget(target),
              });
              recordedAttempts++;
              // Set terminal state so the fallback doesn't emit
              // misleading ALL_ACCOUNTS_INACTIVE when the real issue is quality.
              lastError = `Upstream response failed quality validation: ${quality.reason}`;
              lastStatus = 502;
              stepStatuses.push(502);
              roundEndedOtherwise = true;
              if (offset > 0) fallbackCount++;
              break; // move to next model
            }
            const latencyMs = Date.now() - startTime;
            log.info(
              "COMBO-RR",
              `${modelStr} succeeded (${latencyMs}ms, ${fallbackCount} fallbacks)`
            );
            recordComboRequest(combo.name, modelStr, {
              success: true,
              latencyMs,
              fallbackCount,
              strategy: "round-robin",
              target: toRecordedTarget(target),
            });
            recordedAttempts++;

            const selectedConnectionId =
              result.headers?.get("X-TRouteAI-Selected-Connection-Id") ||
              result.headers?.get("x-trouteai-selected-connection-id") ||
              undefined;
            const effectiveConnectionId = selectedConnectionId || target.connectionId || "";

            const rawModel = parseModel(modelStr).model || modelStr;
            if (provider && rawModel) {
              const dcResult = decayModelFailureCount(provider, effectiveConnectionId, rawModel);
              if (dcResult.cleared) {
                log.info("COMBO-RR", `Model ${modelStr} fully recovered — lockout cleared`);
              } else if (dcResult.newFailureCount > 0) {
                log.debug?.(
                  "COMBO-RR",
                  `Model ${modelStr} decayed to failureCount=${dcResult.newFailureCount}`
                );
              }
            }

            if (provider && provider !== "unknown") {
              recordProviderSuccess(provider, effectiveConnectionId || undefined);
            }

            if (stickyRoundRobinEnabled) {
              recordStickyRoundRobinSuccess(combo.name, target, stickyLimit, filteredTargets);
            } else {
              // True round-robin (stickyLimit <= 1). The counter was advanced
              // eagerly (+1 from the scheduled start index) before this loop ran, so
              // when the scheduled model failed and a *different* model served via
              // fallback, the next request reused the fallback-served model. Advance
              // the pointer past the model that ACTUALLY served (modelIndex) instead,
              // mirroring recordStickyRoundRobinSuccess's served-index logic. Read
              // side applies `% modelCount`, so storing modelIndex + 1 is correct.
              rrCounters.set(combo.name, modelIndex + 1);
            }

            // (re)record the sticky binding so the next turn re-pins (prompt-cache).
            if (_rrSessionSticky.messageHash) {
              const stickyConn = effectiveConnectionId || target.connectionId;
              if (_rrSessionSticky.messageHash === previousResponseKey(body)) {
                // A Responses turn is keyed by the answer it follows; its own answer's id takes
                // over below, so the old one is dropped and a conversation holds one pin.
                clearStickyBinding(_rrSessionSticky.messageHash);
              } else if (stickyConn) {
                const movedFrom = recordStickyBinding(_rrSessionSticky.messageHash, stickyConn);
                if (movedFrom) {
                  log.info(
                    "COMBO-RR",
                    `Conversation moved from account ${movedFrom.slice(0, 8)} to ${stickyConn.slice(0, 8)} (its account could not answer); its prompt prefix is paid once more on the new account`
                  );
                }
              }
            }

            if (provider) {
              const connId = effectiveConnectionId || undefined;
              void (async () => {
                try {
                  const { setLKGP } = await import("../../src/lib/localDb");
                  await Promise.all([
                    setLKGP(combo.name, target.executionKey, provider, connId),
                    setLKGP(combo.name, combo.id || combo.name, provider, connId),
                  ]);
                } catch (err) {
                  log.warn(
                    "COMBO-RR",
                    "Failed to record Last Known Good Provider. This is non-fatal.",
                    {
                      err,
                    }
                  );
                }
              })();
            }
            // Clone is consumed by quality check; original stays unlocked.
            const answered =
              offset > 0
                ? withTRouteAIRoutingHeaders(result, {
                    fallback: "combo-step",
                    fallbackAttempts: offset,
                  })
                : result;
            // A Responses answer's id is noted with the account that gave it, so the turn that
            // names it in previous_response_id follows its conversation there.
            const servedConnection = effectiveConnectionId || target.connectionId;
            return servedConnection && !disableSessionStickiness && isResponsesRequest(body)
              ? noteResponseId(answered, (id) =>
                  recordStickyBinding(responseKey(id), servedConnection)
                )
              : answered;
          }

          // Extract error info
          let errorText = result.statusText || "";
          let retryAfter: ComboRetryAfter | null = null;
          let errorBody: ComboErrorBody = null;
          try {
            const cloned = result.clone();
            try {
              const text = await cloned.text();
              if (text) {
                errorText = text.substring(0, 500);
                errorBody = JSON.parse(text);
                const parsedError = errorBody?.error;
                errorText =
                  (typeof parsedError === "object" && parsedError?.message) ||
                  (typeof parsedError === "string" ? parsedError : null) ||
                  errorBody?.message ||
                  errorText;
                retryAfter = errorBody?.retryAfter || null;
              }
            } catch {
              /* Clone parse failed */
            }
          } catch {
            /* Clone failed */
          }

          if (result.status === 499) {
            log.info(
              "COMBO-RR",
              `Client disconnected (499) during ${modelStr} — stopping combo loop`
            );
            recordComboRequest(combo.name, modelStr, {
              success: false,
              latencyMs: Date.now() - startTime,
              fallbackCount,
              strategy: "round-robin",
              target: toRecordedTarget(target),
            });
            recordedAttempts++;
            return result;
          }

          if (result.status === 429) {
            retryAfter = retryAfter || retryAfterFromRateLimitAnswer(result);
            if (!isUsageLimitAnswer(result)) limitsAreUsageLimits = false;
          }
          if (
            retryAfter &&
            (!earliestRetryAfter || new Date(retryAfter) < new Date(earliestRetryAfter))
          ) {
            earliestRetryAfter = retryAfter;
          }

          if (typeof errorText !== "string") {
            try {
              errorText = JSON.stringify(errorText);
            } catch {
              errorText = String(errorText);
            }
          }

          const isStreamReadinessFailure =
            (result.status === 502 || result.status === 504) &&
            isStreamReadinessFailureErrorBody(errorBody);

          // FIX 5: a local per-API-key token-limit 429 must not cool shared accounts.
          const isTokenLimitBreach =
            result.status === 429 && isTokenLimitBreachErrorBody(errorBody);

          // Round-robin uses the same target-level fallback rule as other combo
          // strategies: non-ok target responses fall through to the next target.
          // Classification stays here only to support cooldown/semaphore pacing,
          // not to decide whether fallback is allowed.
          const rawError = errorBody?.error;
          const structuredError =
            rawError && typeof rawError === "object"
              ? {
                  // Upstream JSON may carry a numeric `code`/`type` (e.g. {"code":40001}).
                  // Coerce to string if present instead of discarding, so downstream string
                  // ops (.toLowerCase, .startsWith) can run safely without type crashes.
                  code:
                    (rawError as Record<string, unknown>).code !== undefined &&
                    (rawError as Record<string, unknown>).code !== null
                      ? String((rawError as Record<string, unknown>).code)
                      : undefined,
                  type:
                    (rawError as Record<string, unknown>).type !== undefined &&
                    (rawError as Record<string, unknown>).type !== null
                      ? String((rawError as Record<string, unknown>).type)
                      : undefined,
                }
              : undefined;
          // A Claude 403 that is not about the account belongs to the request: the account
          // keeps its state (no cooldown), as in handleComboChat.
          const scopedFailure =
            isScopedFailure(result.status, errorText, structuredError) ||
            (result.status === 403 && isClaudeRequestScopedError(provider, 403, errorText));
          const fallbackResult = checkFallbackError(
            result.status,
            errorText,
            0,
            null,
            provider,
            result.headers,
            profile,
            structuredError
          );
          const { cooldownMs } = fallbackResult;
          const selectedConnectionId =
            result.headers?.get("X-TRouteAI-Selected-Connection-Id") ||
            result.headers?.get("x-trouteai-selected-connection-id") ||
            undefined;
          const targetWithConnection = selectedConnectionId
            ? { ...target, connectionId: selectedConnectionId }
            : target;

          const isAllAccountsRateLimited = isAllAccountsRateLimitedResponse(
            result.status,
            result.headers?.get("content-type") ?? null,
            errorText
          );

          // If the entire provider quota is exhausted, mark it so subsequent
          // same-provider targets are skipped immediately. API-key 429s still use
          // the short resilience cooldown, but explicit quota text should stop the
          // combo from trying another target for the same provider in this request.
          // Classify the upstream error and update the exhaustion sets
          // (shared with handleComboChat). Returns whether the provider is fully exhausted.
          const providerExhausted = applyComboTargetExhaustion(targetWithConnection, {
            result,
            fallbackResult,
            errorText,
            rawModel: parseModel(modelStr).model || modelStr,
            isTokenLimitBreach,
            allAccountsRateLimited: isAllAccountsRateLimited,
            sets: { exhaustedProviders, exhaustedConnections, transientRateLimitedProviders },
            log,
            tag: "COMBO-RR",
            exhaustedLogLevel: "debug",
            structuredError,
            pinnedConnectionId: target.connectionId ?? null,
          });
          // The provider's "high load" answer to a turn of a conversation pinned to its account: the
          // turn keeps its account and its pin (the prompt cache is there). Other requests go on as
          // for any failed answer.
          const onPinnedAccount =
            _rrSessionSticky.stuck &&
            !!target.connectionId &&
            target.connectionId === _rrSessionSticky.targets[0]?.connectionId;
          const highLoad = onPinnedAccount && isHighLoadAnswer(result.status, errorText);
          // A short rate limit on the conversation's own account: the turn waits for the reset
          // there and asks again (its prompt cache is there), when the reset is near and inside
          // the budget. Only an answer that ends the account for long (a used-up quota, a
          // refused key) or a reset past that bound lets the turn and its pin move.
          const rateLimitedOnly =
            result.status === 429 &&
            !isTokenLimitBreach &&
            !providerExhausted &&
            !isUsageLimitAnswer(result);
          // A refusal for a rate: when this account may be asked again by this request (the
          // wait doubles from one ask to the next, the answer's own Retry-After when longer,
          // never under a second), and its own reset for the Retry-After the client hears.
          let refusal: { asks: number; waitMs: number; nextAt: number; resetAt: number } | null =
            null;
          if (rateLimitedOnly) {
            const now = Date.now();
            const answerAt = retryAtFromAnswer(result);
            const lockAt = shortLockEndsAt(
              provider,
              targetWithConnection.connectionId,
              parseModel(modelStr).model || modelStr
            );
            const resetMs = Math.max(
              RR_RATE_WAIT_FLOOR_MS,
              (answerAt ?? 0) - now,
              (lockAt ?? 0) - now
            );
            learnFromRateRefusal(semaphoreKey, resetMs);
            const before = rateRefusals.get(modelIndex);
            const asks = (before?.asks ?? 0) + 1;
            const waitMs = before ? Math.max(before.waitMs * 2, resetMs) : resetMs;
            refusal = {
              asks,
              waitMs,
              resetAt: now + resetMs,
              nextAt: asks > RR_RATE_REASKS ? Infinity : now + waitMs,
            };
            rateRefusals.set(modelIndex, refusal);
            rateEnds.push(refusal.resetAt);
          }
          let stayForMs: number | null = null;
          if (onPinnedAccount && refusal && Number.isFinite(refusal.nextAt)) {
            const now = Date.now();
            if (
              refusal.nextAt - now <= PINNED_STAY_MAX_MS &&
              refusal.nextAt + 50 <= waitDeadlineMs &&
              globalAttempts < MAX_GLOBAL_ATTEMPTS
            ) {
              stayForMs = Math.max(100, refusal.nextAt - now + 50);
            }
          }
          // An answer about the request itself (refused by the gateway before sending, or an
          // upstream 400, 413 or 422 that is not about the model or its context, or a Claude 403
          // that is not about the account) goes to the client at once: no other account would
          // answer it differently, and the conversation keeps its account and its pin.
          const aboutTheRequest =
            result.headers?.get?.("x-trouteai-request-fault") === "1" ||
            ([400, 413, 422].includes(result.status) &&
              !isContextOverflow400(errorText) &&
              !isParamValidation400(errorText) &&
              !isModelScoped400(errorText)) ||
            (result.status === 403 &&
              !providerExhausted &&
              isClaudeRequestScopedError(provider, 403, errorText));
          // "Too long" from a combo whose targets are all this model, on a provider whose every
          // account has the same window (SAME_WINDOW_ON_EVERY_ACCOUNT): every other account
          // would say the same. A combo with another model, or another provider, keeps going:
          // that model or account may have a larger window.
          const tooLongForEveryTarget =
            isTooLongOnEveryAccount(provider, result.status, errorText) &&
            filteredTargets.every((other) => other.modelStr === modelStr);
          if (aboutTheRequest || tooLongForEveryTarget) {
            recordComboRequest(combo.name, modelStr, {
              success: false,
              latencyMs: Date.now() - startTime,
              fallbackCount,
              strategy: "round-robin",
              target: toRecordedTarget(target),
            });
            recordedAttempts++;
            log.warn(
              "COMBO-RR",
              `${modelStr} answered ${result.status} about the request itself; not tried on other accounts`
            );
            return result;
          }
          // Mirrors handleComboChat's exhaustion-point release above.
          if (!highLoad && stayForMs === null) {
            releaseStickyPinOnFailure(
              _rrSessionSticky.messageHash,
              targetWithConnection.connectionId
            );
          }

          // Transient errors → mark in semaphore so round-robin stops stampeding this target.
          if (
            !isStreamReadinessFailure &&
            !isTokenLimitBreach &&
            !scopedFailure &&
            TRANSIENT_FOR_SEMAPHORE.includes(result.status) &&
            cooldownMs > 0
          ) {
            // A rate limit pauses the account's slots until its own reset, not the longer generic
            // cooldown: the slots are free again the moment the account takes requests again.
            const slotPauseMs = Math.min(cooldownMs, SLOT_PAUSE_MAX_MS);
            semaphore.markRateLimited(semaphoreKey, slotPauseMs);
            log.warn(
              "COMBO-RR",
              `${modelStr} error ${result.status}, slots paused ${slotPauseMs}ms`
            );
          }
          // The upstream refused for a rate, or said it is under high load: one fewer at once.
          if (rateLimitedOnly || isHighLoadAnswer(result.status, errorText)) {
            shrinkAfterRateLimit(semaphoreKey);
          }

          if (isAllAccountsRateLimited) {
            log.info(
              "COMBO-RR",
              `All accounts rate-limited for ${modelStr}, falling back to next model`
            );
          }

          if (stayForMs !== null) {
            const waitedFrom = Date.now();
            log.info(
              "COMBO-RR",
              `Waiting ${seconds(stayForMs)}s for account ${pinnedAccount} of the conversation: rate limited (429)`
            );
            // The slot is given back for the sleep and taken again after it.
            release();
            release = () => {};
            if (!(await waitUnlessLeft(stayForMs, signal))) {
              log.info("COMBO-RR", "Client disconnected while waiting for its account");
              recordComboRequest(combo.name, modelStr, {
                success: false,
                latencyMs: Date.now() - startTime,
                fallbackCount,
                strategy: "round-robin",
                target: toRecordedTarget(target),
              });
              recordedAttempts++;
              return errorResponse(499, "Client disconnected");
            }
            const slotAgain = await takeSlotAgain();
            if (slotAgain === "aborted") {
              log.info("COMBO-RR", "Client disconnected while waiting for its account");
              return errorResponse(499, "Client disconnected");
            }
            if (slotAgain) {
              release = slotAgain;
              log.info(
                "COMBO-RR",
                `Waited ${seconds(Date.now() - waitedFrom)}s for account ${pinnedAccount}; asking it again`
              );
              // The wait is its own: it does not use up one of the combo's retries.
              retry--;
              waitedForReset = true;
              continue;
            }
            log.info(
              "COMBO-RR",
              `Waited ${seconds(Date.now() - waitedFrom)}s for account ${pinnedAccount}; no slot of it came free inside the budget`
            );
          }

          // Transient error → retry same model.
          // A token-limit 429 is terminal for the client — never retry it.
          const isTransient =
            !isStreamReadinessFailure &&
            !isTokenLimitBreach &&
            [408, 429, 500, 502, 503, 504].includes(result.status);
          if (
            retry < maxRetries &&
            isTransient &&
            !refusal &&
            !providerExhausted &&
            !retryAfterOutlastsRetry(result, retryDelayMs)
          ) {
            continue;
          }

          // Done with this model
          recordComboRequest(combo.name, modelStr, {
            success: false,
            latencyMs: Date.now() - startTime,
            fallbackCount,
            strategy: "round-robin",
            target: toRecordedTarget(target),
          });
          recordedAttempts++;
          lastError = errorText || String(result.status);
          lastStatus = result.status;
          stepStatuses.push(result.status);
          if (refusal) {
            // Asked for the last time by this request: no further wait for it, but no other ending.
            if (Number.isFinite(refusal.nextAt)) usableAgainAt.push(refusal.nextAt);
          } else {
            roundEndedOtherwise = true;
          }
          // A refusal for a rate ends at its reset; a used-up quota at the answer's Retry-After.
          setAside.set(modelIndex, {
            key: semaphoreKey,
            until: refusal ? refusal.resetAt : retryAtFromAnswer(result),
          });
          if (offset > 0) fallbackCount++;
          // A pinned turn never leaves its account for "high load": it had its retry there.
          if (highLoad) {
            log.warn(
              "COMBO-RR",
              `${modelStr} answered "high load"; the conversation stays on its account`
            );
            return result;
          }
          log.warn("COMBO-RR", `${modelStr} failed, trying next model`, { status: result.status });

          if (
            resilienceSettings.providerCooldown.enabled &&
            provider &&
            provider !== "unknown" &&
            !scopedFailure &&
            !highLoad &&
            !(
              (result.status === 500 || result.status === 429) &&
              hasPerModelQuota(provider, parseModel(modelStr).model || modelStr)
            )
          ) {
            recordProviderCooldown(
              provider,
              targetWithConnection.connectionId ?? undefined,
              resilienceSettings
            );
          }

          const fallbackWaitMs =
            fallbackDelayMs > 0 && cooldownMs > 0 && cooldownMs <= MAX_FALLBACK_WAIT_MS
              ? Math.min(cooldownMs, fallbackDelayMs)
              : 0;
          if ([502, 503, 504].includes(result.status) && fallbackWaitMs > 0) {
            log.debug?.("COMBO-RR", `Waiting ${fallbackWaitMs}ms before fallback to next model`);
            await new Promise((resolve) => {
              const timer = setTimeout(resolve, fallbackWaitMs);
              signal?.addEventListener(
                "abort",
                () => {
                  clearTimeout(timer);
                  resolve(undefined);
                },
                { once: true }
              );
            });
            if (signal?.aborted) {
              log.info("COMBO-RR", `Client disconnected during fallback wait — aborting`);
              return errorResponse(499, "Client disconnected");
            }
          }

          break;
        }
      } finally {
        // ALWAYS release semaphore slot
        recordSlotHold(combo.name, Date.now() - slotTakenAt);
        endLarge?.();
        release();
      }
    }
  } finally {
    // A slot the queue handed over goes back on every way out of the loop, a throw included.
    grantedSlot?.release();
    grantedSlot = null;
  }

  // All models exhausted
  const latencyMs = Date.now() - startTime;

  // Every compat-kept target was skipped as unavailable and NONE was ever
  // attempted (recordedAttempts === 0). Before crystallizing 503, probe the targets
  // the compat pre-filter rejected — a compat-rejected-but-healthy provider is a
  // valid last-resort fallback tier, not a permanently dropped target.
  if (recordedAttempts === 0 && compatRejectedTargets.length > 0) {
    const compatFallbackResult = await attemptCompatRejectedFallback(compatRejectedTargets, body, {
      handleSingleModel,
      isModelAvailable,
      isProviderInCooldown: (target) =>
        resilienceSettings.providerCooldown.enabled &&
        Boolean(target.provider && target.provider !== "unknown") &&
        isProviderInCooldown(
          target.provider as string,
          target.connectionId as string | undefined,
          resilienceSettings
        ),
      log,
      strategy: "round-robin",
    });
    if (compatFallbackResult) {
      recordComboRequest(combo.name, null, {
        success: true,
        latencyMs: Date.now() - startTime,
        fallbackCount,
        strategy: "round-robin",
      });
      return compatFallbackResult;
    }
  }

  if (recordedAttempts === 0) {
    recordComboRequest(combo.name, null, {
      success: false,
      latencyMs,
      fallbackCount,
      strategy: "round-robin",
    });
  }

  // No step answered, and one refused with no output: that refusal is the answer.
  if (refusedAnswer) return refusedAnswer;

  // No account answered and at least one was refused or skipped for a rate (a 429 of its own,
  // a short lock, a paused slot or the learned pace; the request may never have sent anything):
  // a 429 with the first reset still ahead (at least a second), never a 503, whatever round,
  // wait or cap ended the waiting. The 503 below is left for accounts that are switched off,
  // used up for long, without credentials or not allowed for the key.
  if (rateEnds.length > 0 && (lastStatus === null || lastStatus === 429)) {
    const now = Date.now();
    const resets = rateEnds.filter((t) => t > now);
    const retryAt = new Date(
      Math.max(now + RR_RATE_WAIT_FLOOR_MS, resets.length ? Math.min(...resets) : 0)
    ).toISOString();
    const retryHuman = formatRetryAfter(retryAt);
    const told = withoutResetNote(
      lastError || `Every account of combo '${combo.name}' is rate limited by the provider`
    );
    log.warn("COMBO-RR", `All accounts rate limited | ${told} (${retryHuman})`);
    return unavailableResponse(429, told, retryAt, retryHuman, { usageLimit: false });
  }

  if (!lastStatus) {
    return new Response(
      JSON.stringify({
        error: {
          message: noFreeAccountMessage(rrSkipTally),
          type: "service_unavailable",
          code: "ALL_ACCOUNTS_INACTIVE",
        },
      }),
      { status: 503, headers: { "Content-Type": "application/json" } }
    );
  }

  const status = comboFinalStatus(stepStatuses, lastStatus);
  const msg = lastError || "All round-robin combo models unavailable";

  if (earliestRetryAfter && isRetryAfterEligibleStatus(status)) {
    const retryHuman = formatRetryAfter(toRetryAfterDisplayValue(earliestRetryAfter));
    // The step's own text may end with its "(reset after ...)" already: one, the true one.
    const told = withoutResetNote(msg);
    log.warn("COMBO-RR", `All models failed | ${told} (${retryHuman})`);
    return unavailableResponse(status, told, earliestRetryAfter, retryHuman, {
      usageLimit: limitsAreUsageLimits,
    });
  }

  log.warn("COMBO-RR", `All models failed | ${msg}`);
  return new Response(JSON.stringify(buildErrorBody(status, msg)), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
