/**
 * Round-robin combo dispatcher.
 *
 * Each request goes to the next account in turn. Every account has its own slots (the count
 * adapts between concurrencyPerModel and its ceiling, combo/adaptiveSlots.ts); a request whose
 * targets are all busy waits in the combo's one fair queue (combo/fairQueue.ts) for the first
 * slot that frees, inside one wait budget. A turn of a known conversation stays on its account
 * (its prompt cache is there) and waits for it while that is short; a new conversation starts
 * on the least busy account (combo/leastBusy.ts). Rate limits are learned per account and
 * waited out (combo/roundRobinWaits.ts).
 *
 * @internal
 */
import { cloneForQuality } from "./preContentTransportFailure.ts";
import {
  checkFallbackError,
  decayModelFailureCount,
  formatRetryAfter,
  getModelLockoutInfo,
  getRuntimeProviderProfile,
  hasPerModelQuota,
  isModelLocked,
  recordProviderSuccess,
} from "../accountFallback.ts";
import {
  buildErrorBody,
  errorResponse,
  unavailableResponse,
  errorResponseWithComboDiagnostics,
  logRetryHintUnreadable,
  readProseRetryAfter,
} from "../../utils/error.ts";
import { withTRouteAIRoutingHeaders } from "@/domain/trouteaiResponseMeta";
import { runAsAnswerFallback } from "../answerFallbackContext.ts";
import {
  buildRecoveryHint,
  buildAllTargetsCoolingDownResponse,
  type PreDispatchExclusion,
} from "./pinRecovery.ts";
import { buildContextBudgetResponse } from "./budgetExhaustion.ts";
import { formatExhaustedConnectionKey } from "./comboDiagFormat.ts";
import { collectQuotaWindowExclusions, formatQuotaSkipMessage } from "./quotaSkipDiagnostics.ts";
import { recordComboRequest, recordPersistedSkipBypass } from "../comboMetrics.ts";
import {
  expandComboSystemPromptIfPresent,
  resolveTargetFingerprint,
} from "../comboAgentMiddleware.ts";
import {
  resolveComboConfig,
  getDefaultComboConfig,
  resolveConcurrencyCeiling,
} from "../comboConfig.ts";
import { getHiddenModelsByProvider } from "@/models";
import * as semaphore from "../rateLimitSemaphore.ts";
import { getCircuitBreaker } from "../../../src/shared/utils/circuitBreaker";
import { parseModel } from "../model.ts";
import {
  applySessionStickiness,
  clearStickyBinding,
  clearStickyBindingsForCombo,
  deriveMessageHash,
  normalizeStickinessMessages,
  recordStickyBinding,
  resolveDisableSessionStickiness,
} from "./sessionStickiness.ts";
import { makeConnectionConcurrencyResolver } from "./concurrencyCaps.ts";
import {
  growWhileWaiting,
  shrinkAfterRateLimit,
  slotLimit,
  slotsNow,
} from "./adaptiveSlots.ts";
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
} from "./fairQueue.ts";
import {
  LARGE_REQUEST_TOKENS,
  noteLargeStart,
  rankStartCandidates,
  readLimitedConnectionIds,
  recordSlotUse,
} from "./leastBusy.ts";
import { jsonLength } from "../../utils/jsonSize.ts";
import { isClaudeRequestScopedError } from "../errorClassifier.ts";
import {
  learnFromRateRefusal,
  maskAccount,
  noteStart,
  paceWaitMs,
  retryAfterOutlastsRetry,
  retryAtFromAnswer,
  RR_WAIT_BUDGET_MS,
  seconds,
  shortLockEndsAt,
  targetUsableAt,
  waitUnlessLeft,
  withoutResetNote,
} from "./roundRobinWaits.ts";
import {
  isResponsesRequest,
  noteResponseId,
  previousResponseKey,
  responseKey,
} from "./responseAffinity.ts";
import { orderTargetsByEvalScores } from "../evalRouting.ts";
import {
  applyPromptCacheAffinity,
  expandPromptCacheAffinityTargets,
  findSameStepIndex,
} from "./promptCacheAffinity.ts";
import { classifyComboOutcome, redactConnectionLabel } from "./comboErrorAggregation.ts";
import type { ComboErrorEntry } from "./comboErrorAggregation.ts";
import {
  getRemainingCooldownMs,
  isProviderInCooldown,
  recordProviderCooldown,
} from "../providerCooldownTracker.ts";
import { newComboSkipTally, noFreeAccountMessage, noteCoolingSkip, noteOtherSkip } from "./skipTally.ts";
import {
  resolveResilienceSettings,
  type ResilienceSettings,
} from "../../../src/lib/resilience/settings";
import { applyReasoningBufferToBody } from "../reasoningTokenBuffer.ts";
import type {
  ComboLike,
  ComboRetryAfter,
  ComboErrorBody,
  HandleRoundRobinOptions,
} from "./types.ts";
import {
  MAX_RR_COUNTERS,
  rrCounters,
  rrStickyTargets,
  getStickyRoundRobinStartIndex,
  recordStickyRoundRobinSuccess,
  resolveComboStickyRoundRobinLimit,
  rotateWithinVisionTiers,
} from "./rrState.ts";
import { expandTargetsForAllStrategies } from "./connectionAwareExpansion.ts";
import {
  comboStepHoldsReasoning,
  validateResponseQuality,
  releaseQualityClone,
  releaseRejectedQualityResponse,
  toRetryAfterDisplayValue,
} from "./validateQuality.ts";
import { isTrustedEmptyTurn } from "./emptyTurnTrust.ts";
import { getEmptyTurnDiagnostics } from "../../utils/emptyTurnPolicy.ts";
import {
  AGENTIC_STALL_COMBO_REASON,
  agenticStallOutcome,
  isAgenticStallComboAttempt,
} from "./agenticStallFailover.ts";
import { holdAttemptResponse } from "./truncatedStreamFailover.ts";
import {
  TRANSIENT_FOR_SEMAPHORE,
  isHighLoadAnswer,
  MAX_FALLBACK_WAIT_MS,
  classifyQualityFailure,
  COMBO_LOOP_SAFETY_TIMEOUT_MS,
  isAllAccountsRateLimitedResponse,
  clampComboDepth,
  clampGlobalAttempts,
  isComboRequestScopedFailure as isScopedFailure,
  resolveDelayMs,
  comboModelNotFoundResponse,
  isStreamReadinessFailureErrorBody,
  isLocalKeyPolicyBreachErrorBody,
  isAccountSemaphoreCapacityFailure,
  isLocalQueueCapacityErrorBody,
  isLocalProcessPressureResponse,
  isProviderCircuitOpenResult,
  toRecordedTarget,
  getExhaustedTargetSkipReason,
  requestScopedReplayKey,
  resolvePersistedConnectionCooldownSkipReason,
  isContextOverflow400,
  isParamValidation400,
  isModelScoped400,
} from "./comboPredicates.ts";
import { isTooLongOnEveryAccount } from "../../utils/contextOverflowError.ts";
import { isInstanceDraining as isDraining } from "../../utils/drainStatus.ts";
import {
  handlePreContentStreamRetry,
  isProviderSafetyStreamFailure,
  qualityValidationFailure,
} from "./executeTargetClassify.ts";
import {
  handleEmptyContentRetry,
  isEmptyContentResponse,
  isEarlyEofResponse,
} from "./emptyContentRetry.ts";
import { isEmptyStreamSiblingRecoveryEnabled } from "../streamRecovery.ts";
import { waitForCooldownAwareRetry } from "../../../src/sse/services/cooldownAwareRetry.ts";
import { getCachedProviderConnectionById } from "../../../src/lib/db/readCache.ts";
import { applyComboTargetExhaustion } from "./targetExhaustion.ts";
import { isRetryAfterEligibleStatus } from "./unavailableRetryGate.ts";
import { createRRDashboardEvents, selectedConnectionIdOf } from "./rrDashboardEvents.ts";
import {
  noteRefusedAccount,
  refusedAccountKey,
  refusedAccountsOf,
  requestRefusedLine,
  type RefusedAccounts,
} from "./refusalAccounts.ts";
import { noteRefusalsAnsweredElsewhere } from "../accountRefusals.ts";
import { attemptCompatRejectedFallback } from "./comboCompatFallback.ts";
import { applyRequestTagRouting } from "./autoStrategy.ts";
import { recordLkgpPin } from "./recordLkgpPin.ts";
import {
  expandProviderWildcardsInCombo,
  expandProviderWildcardsInCollection,
} from "./providerWildcard.ts";
import { resolveShadowTargets, scheduleShadowRouting } from "./shadowRouting.ts";
import {
  computeCompatRejectedTargets,
  countVisionSkippedAhead,
  deriveRequestCompatibilityRequirements,
  describeCapabilityFilterExhaustion,
  resolveTargetRequestCompatibility,
  partitionConfirmedVisionTargets,
  resolveComboTargets,
} from "./comboStructure.ts";
import { getKnownContextOverflow } from "./knownContextOverflow.ts";
import { buildContextOverflowResponse } from "./targetResolution.ts";
import { resolveOutputLimitPolicy } from "./outputLimitPolicy.ts";
import { releaseStickyPinOnFailure, clearStaleLKGP } from "../combo.ts";
import { resolveComboDailyReset } from "./comboDailyResetClock.ts";
import { resolveTargetTokenLimit } from "./targetTokenLimit.ts";
import { isProviderProbeResponse } from "../../../src/shared/utils/providerProbeResult.ts";
import { recordLocalCircuitRefusal } from "./localCircuitRefusal.ts";
import {
  comboFinalStatus,
  isUsageLimitAnswer,
  retryAfterFromRateLimitAnswer,
} from "./finalStatus.ts";

// The longest a turn of a known conversation waits for a slot of its own full account before it
// goes on to the other accounts: a slot frees within one first frame, and a move costs the
// conversation its prompt cache (a cold send on the other account). Bounded by the wait budget.
const PINNED_WAIT_MAX_MS = 30_000;
// The longest a turn of a known conversation waits for its own account to come back from a
// short rate limit (a 429, or the lock one left) before it goes on to the other accounts.
// Bounded by the wait budget; a longer reset moves the turn as before.
const PINNED_STAY_MAX_MS = 20_000;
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
 * Handle a round-robin combo: each request goes to the next account in turn, with per-account
 * slots, one fair queue for busy combos, conversations kept on their account, and rate limits
 * waited out inside one wait budget.
 */
export async function handleRoundRobinCombo({
  body,
  combo,
  handleSingleModel,
  isModelAvailable,
  log,
  settings,
  allCombos,
  signal,
  apiKeyAllowedConnections = null,
  hiddenModelsByProvider = getHiddenModelsByProvider(),
  deferContextOverflowWhenCompressible = false,
  sourceFormat = null,
  relayOptions,
  perTargetAdmission = null,
  heldAttempt = {},
  scheduleTime = Date.now(),
  priority = null,
  conversationKey = null,
  clientKey = null,
}: HandleRoundRobinOptions & { scheduleTime?: number }): Promise<Response> {
  const config = settings
    ? resolveComboConfig(combo, settings)
    : {
        ...getDefaultComboConfig(),
        ...(combo.config || {}),
        // See resolveComboConfig's failoverBeforeRetryExplicit comment in
        // comboConfig.ts (no `settings` here, so only the combo's own config
        // can opt in).
        failoverBeforeRetryExplicit:
          (combo.config as Record<string, unknown> | undefined)?.failoverBeforeRetry === true,
      };
  // A huge or negative concurrencyPerModel would open an unbounded semaphore (or deadlock at 0).
  const concurrency = Math.min(Math.max(config.concurrencyPerModel ?? 3, 1), 32);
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

  let orderedTargets = resolveComboTargets(
    rrExpandedCombo,
    rrExpandedAllCombos,
    clampComboDepth(config.maxComboDepth),
    hiddenModelsByProvider
  );
  // Connection-aware expansion is opt-in. Rotation granularity becomes model x connection: each
  // account occupies its own rotation slot.
  const expansionExclusions: PreDispatchExclusion[] = [];
  orderedTargets = await expandTargetsForAllStrategies({
    strategy: "round-robin",
    targets: orderedTargets,
    comboName: combo.name,
    config: combo.config,
    settings: settings as Record<string, unknown> | null | undefined,
    log,
    apiKeyAllowedConnectionIds: apiKeyAllowedConnections,
    exclusions: expansionExclusions,
  });
  // Classify at the expansion boundary: later filters may empty a surviving
  // pool for unrelated reasons and must retain their own error contracts.
  if (orderedTargets.length === 0) {
    const coolingDown = buildAllTargetsCoolingDownResponse(expansionExclusions);
    if (coolingDown) return coolingDown;
  }
  const tagFilteredTargets = await applyRequestTagRouting(orderedTargets, body, log);
  const evalRankedTargets = orderTargetsByEvalScores(tagFilteredTargets, config.evalRouting, log);
  // A request clearly larger than every target's known window is answered at once, in the
  // wording clients compact on, unless compression may still shrink it for this request.
  const knownContextOverflow = deferContextOverflowWhenCompressible
    ? null
    : getKnownContextOverflow(evalRankedTargets, body);
  if (knownContextOverflow) {
    return buildContextOverflowResponse(knownContextOverflow, evalRankedTargets, log);
  }
  // Align with the main/auto paths: combo config OR top-level settings.
  const rrCompatFailOpen =
    (config as { compatFilterFailOpen?: unknown }).compatFilterFailOpen === true ||
    (settings as { compatFilterFailOpen?: unknown } | null | undefined)?.compatFilterFailOpen ===
      true;
  const compatibility = resolveTargetRequestCompatibility(
    evalRankedTargets,
    body,
    log,
    "Context-aware round-robin fallback",
    {
      failOpen: rrCompatFailOpen,
      ...resolveOutputLimitPolicy(config, settings, sourceFormat),
    }
  );
  let filteredTargets = compatibility.targets;
  // Keep the targets the compat pre-filter rejected so they can serve as a
  // last-resort fallback tier. The pre-filter drops request-incompatible targets
  // BEFORE availability is known; if every compat-kept target then turns out to be
  // runtime-unavailable, we must reconsider these before returning 503, instead of
  // permanently dropping a compat-rejected-but-healthy provider.
  // Automatic cap fallback is intentionally restricted to its safe subset.
  const compatRejectedTargets = compatibility.usedAutomaticOutputCapFallback
    ? []
    : computeCompatRejectedTargets(evalRankedTargets, filteredTargets, body);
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
    resolveShadowTargets(combo, config, allCombos, hiddenModelsByProvider, scheduleTime),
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
          (isModelAvailable
            ? (await isModelAvailable(stickyTarget.modelStr, stickyTarget)) === true
            : true);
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
  // The rotation's own list: the counter and the sticky batch count over it, whatever order the
  // stickiness or the prompt-cache affinity below gives this request.
  const initialTargets = [...filteredTargets];
  const { startIndex, counter } = getStickyRoundRobinStartIndex(
    combo.name,
    initialTargets,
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
  // A binding recorded while stickiness was on would keep re-promoting its account.
  if (disableSessionStickiness) clearStickyBindingsForCombo(combo.name);
  // A Responses turn that sends only its new input belongs to the answer it names: it follows
  // that answer's account, and is placed anew only when the answer is not known. Otherwise a
  // session the client names itself (its session header) is the key.
  const keyedByResponse = previousResponseKey(body) !== null;
  const _rrSessionSticky = disableSessionStickiness
    ? ({ targets: filteredTargets, messageHash: null, stuck: false } as const)
    : await applySessionStickiness(
        filteredTargets,
        // Normalize both wire shapes (.messages / Responses-API .input) so RR
        // stickiness engages on the /v1/responses surface, not just Chat Completions.
        normalizeStickinessMessages(body as { messages?: unknown; input?: unknown }),
        // One account per conversation: the key is the conversation's own, not scoped by combo.
        undefined,
        { sessionKey: previousResponseKey(body) ?? conversationKey }
      );
  const rrAffinity = applyPromptCacheAffinity(
    filteredTargets,
    body,
    rrAffinityEnabled,
    // Global: a conversation's turns stay on the account its shared prompt prefix points at,
    // whichever model that account serves (its prompt cache is there).
    "global",
    relayOptions?.sessionId
  );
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
  // The scheduled target keeps its turn wherever the affinity moved it in this request's list.
  const scheduledTarget = initialTargets[startIndex % initialTargets.length];
  let rrStartIndex = scheduledTarget
    ? findSameStepIndex(filteredTargets, scheduledTarget)
    : startIndex % filteredTargets.length;
  if (rrAffinity.applied || rrStartIndex < 0) {
    rrStartIndex = rrAffinity.applied ? 0 : startIndex % filteredTargets.length;
  }
  if (_rrSessionSticky.stuck) {
    const stickyIdx = filteredTargets.findIndex(
      (t) => t.connectionId === _rrSessionSticky.targets[0]?.connectionId
    );
    if (stickyIdx >= 0) rrStartIndex = stickyIdx;
  }

  // Targets whose vision is not confirmed are a last resort for an image request: the rotation
  // goes round the confirmed ones first and reaches the others only after them. The partition is
  // stable (a no-op unless the affinity reordered the list); the start follows its target.
  const rrVisionTiers = partitionConfirmedVisionTargets(
    filteredTargets,
    deriveRequestCompatibilityRequirements(body)
  );
  const rrConfirmedCount = rrVisionTiers.confirmedCount;
  if (rrConfirmedCount > 0) {
    const pivot = filteredTargets[rrStartIndex % modelCount];
    filteredTargets = rrVisionTiers.targets;
    rrStartIndex = Math.max(0, filteredTargets.indexOf(pivot));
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
    // The confirmed vision tier still goes first, in the least-busy order within each tier.
    if (rrConfirmedCount > 0 && rrConfirmedCount < modelCount) {
      newConversationOrder = [
        ...newConversationOrder.filter((index) => index < rrConfirmedCount),
        ...newConversationOrder.filter((index) => index >= rrConfirmedCount),
      ];
    }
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
  // Every failed target's outcome, for the diagnostics of an answer that ends the request.
  const rrOutcomes: Array<ComboErrorEntry> = [];
  // The configurable attempt budget (clamped to the hard cap).
  const maxGlobalAttempts = clampGlobalAttempts(config.maxGlobalAttempts);
  // Opt-in (EMPTY_STREAM_SIBLING_RECOVERY_ENABLED): an empty answer is asked again elsewhere.
  const emptyStreamSiblingRecovery = isEmptyStreamSiblingRecoveryEnabled();
  const preContentTransportRecovery =
    clientRequestedStream && resilienceSettings.streamRecovery.enabled === true;
  let encounteredTransportReadFailure = false;
  const clientGone = () =>
    (emptyStreamSiblingRecovery || preContentTransportRecovery) && signal?.aborted === true;
  // A stale Last Known Good pin is cleared once per target of this request, not on every visit.
  const lkgpCleared = new Set<string>();
  const clearLkgpOnce = (t: (typeof filteredTargets)[number]) => {
    if (lkgpCleared.has(t.executionKey)) return;
    lkgpCleared.add(t.executionKey);
    clearStaleLKGP(combo.name, t.executionKey, combo.id, log, "COMBO-RR", undefined, t);
  };

  const retryEmptyContent = ({
    response,
    errorText,
    modelStr,
    retry,
    target,
  }: {
    response: Response;
    errorText: string;
    modelStr: string;
    retry: number;
    target: (typeof filteredTargets)[number];
  }) => {
    const state = {
      comboErrors: rrOutcomes,
      fallbackCount,
      lastError,
      lastStatus,
      observeFailure: (_quotaExhausted: boolean, _executionKey?: string) => {},
      recordedAttempts,
    };
    const outcome = handleEmptyContentRetry({
      response,
      errorText,
      modelStr,
      retry,
      protectedPriorityTarget: false,
      target,
      state,
      deps: {
        maxRetries,
        signal,
        combo,
        strategy: "round-robin",
        startTime,
        sticky: _rrSessionSticky,
        releaseStickyPinOnFailure,
      },
    });
    fallbackCount = state.fallbackCount;
    lastError = state.lastError;
    lastStatus = state.lastStatus;
    recordedAttempts = state.recordedAttempts;
    return outcome;
  };

  // A hung target (per-model timeout off) must not freeze the request: the whole loop is
  // bounded by the combo's own time limit, or a hard ceiling. Every wait inside it ends sooner.
  const rrConfiguredTimeoutMs = (config as { comboTimeoutMs?: number }).comboTimeoutMs ?? 0;
  const rrLoopSafetyMs =
    rrConfiguredTimeoutMs > 0 ? rrConfiguredTimeoutMs : COMBO_LOOP_SAFETY_TIMEOUT_MS;
  let rrExpired = false;
  let rrResolveSafety: ((res: Response) => void) | null = null;
  const rrSafetyPromise = new Promise<Response>((resolve) => {
    rrResolveSafety = resolve;
  });
  let rrLoopSafetyTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    rrExpired = true;
    log.warn(
      "COMBO-RR",
      `Round-robin loop exceeded ${rrLoopSafetyMs}ms without a terminal response — force-terminating`
    );
    rrResolveSafety?.(
      errorResponse(
        504,
        `Round-robin combo exceeded ${rrLoopSafetyMs}ms without a terminal response`
      )
    );
  }, rrLoopSafetyMs);
  rrLoopSafetyTimer.unref?.();

  // Per-request in-memory set of providers whose quota is fully exhausted.
  // When a target returns a quota-exhausted 429, remaining targets from the same
  // provider are skipped to avoid the cascade through N same-provider targets.
  const exhaustedProviders = new Set<string>();
  const exhaustedConnections = new Set<string>();
  const transientRateLimitedProviders = new Set<string>();
  // Same-model targets after a request-scoped refusal: another account answers it the same way.
  const rejectedModelKeys = new Set<string>();
  // The accounts that refused this request with no output, per model (a second one refuses it).
  const refusedAccounts: RefusedAccounts = new Map();

  // Try each model starting from the round-robin target. A target whose slots are all taken
  // is not waited on alone: it is set aside, the others are tried, and when nothing else is
  // left the request waits in the combo's one fair queue for the first slot that frees on
  // any of the busy targets, up to the wait budget.
  const visitOrder: number[] =
    newConversationOrder ??
    Array.from({ length: modelCount }, (_, i) =>
      rotateWithinVisionTiers(i, rrStartIndex, modelCount, rrConfirmedCount)
    );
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
      if (clientGone()) return errorResponse(499, "Client disconnected");
      // Stop launching new work once the safety timer fired.
      if (rrExpired) break;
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
          if (globalAttempts + modelCount * (maxRetries + 1) > maxGlobalAttempts) break;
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
      if (rejectedModelKeys.has(requestScopedReplayKey(modelStr))) {
        log.info("COMBO-RR", `Skipping ${modelStr} — same request already refused request-scoped`);
        noteOtherSkip(rrSkipTally);
        roundEndedOtherwise = true;
        setAside.set(modelIndex, { key: semaphoreKey, until: null });
        if (offset > 0) fallbackCount++;
        continue;
      }
      const rrEvents = createRRDashboardEvents(
        combo.name,
        modelIndex,
        provider,
        modelStr,
        target.connectionId
      );
      const allowRateLimitedConnection =
        Boolean(provider && provider !== "unknown") && transientRateLimitedProviders.has(provider);
      if (allowRateLimitedConnection && target.connectionId) {
        const persistedSkip = await resolvePersistedConnectionCooldownSkipReason(
          target,
          (id) => getCachedProviderConnectionById(id),
          allowRateLimitedConnection
        );
        if (persistedSkip) {
          log.info("COMBO-RR", persistedSkip);
          clearLkgpOnce(target);
          noteOtherSkip(rrSkipTally);
          roundEndedOtherwise = true;
          setAside.set(modelIndex, { key: semaphoreKey, until: null });
          if (offset > 0) fallbackCount++;
          continue;
        }
        recordPersistedSkipBypass(combo.name);
      }
      const targetForAttempt = allowRateLimitedConnection
        ? { ...target, allowRateLimitedConnection: true, fallbackAttempts: offset }
        : { ...target, fallbackAttempts: offset };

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
        if (available !== true) {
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
            clearLkgpOnce(target);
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
        clearLkgpOnce(target);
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
        clearLkgpOnce(target);
        roundEndedOtherwise = true;
        setAside.set(modelIndex, { key: semaphoreKey, until: null });
        if (offset > 0) fallbackCount++;
        continue;
      }

      // Per-target lane-aware admission probe: strictly non-blocking, a no-op with lanes off.
      if (
        perTargetAdmission &&
        !(await perTargetAdmission({ modelStr, executionKey: target.executionKey, body }))
      ) {
        log.info("COMBO-RR", `Skipping ${modelStr} — admission lane full`);
        noteOtherSkip(rrSkipTally);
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
      let emptyTurnConnectionId: string | null = null;
      try {
        for (let retry = 0; retry <= maxRetries; retry++) {
          // A client that left is not asked for again: no retry, no next account.
          if (signal?.aborted) {
            log.info("COMBO-RR", `Client disconnected — not sent to ${modelStr}`);
            return errorResponse(499, "Client disconnected");
          }
          globalAttempts++;
          if (globalAttempts > maxGlobalAttempts) {
            log.warn(
              "COMBO-RR",
              `Maximum combo attempts (${maxGlobalAttempts}) exceeded. Terminating loop to prevent runaway requests.`
            );
            // Every account refused for a rate: the client hears that 429, not a 503.
            if (rateRefusals.size > 0 && !roundEndedOtherwise) {
              capReached = true;
              visitOrder.length = 0;
              busyTargets.clear();
              break;
            }
            return buildContextBudgetResponse(lastError, rrOutcomes, {
              poolSize: modelCount,
              attempted: globalAttempts,
              excluded: [
                ...[...exhaustedProviders].map((p) => ({ provider: p, reason: "exhausted" })),
                ...[...exhaustedConnections].map((c) => formatExhaustedConnectionKey(String(c))),
              ],
              attemptOrder: rrOutcomes.map((o) => ({
                provider: o.model.split("/")[0] || "unknown",
                model: o.model,
              })),
              terminalReason: "max_attempts_exceeded",
              recovery: buildRecoveryHint("max_attempts_exceeded"),
            });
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
            const buffered = applyReasoningBufferToBody(bodyRecord, modelStr, {
              enabled: reasoningTokenBufferEnabled,
            });
            if (buffered && buffered.buffered !== buffered.current) {
              // Safe to have written in place: bodyRecord is the per-attempt copy above.
              log.debug?.(
                "COMBO-RR",
                `Reasoning model ${modelStr}: adjusted ${buffered.field} ${buffered.current} -> ${buffered.buffered}`
              );
            }
          }

          // The combo's system_message template, expanded per target (round-robin branches
          // here, not through the shared attempt loop).
          attemptBody = expandComboSystemPromptIfPresent(attemptBody, combo, {
            modelId: modelStr,
            providerId: provider !== "unknown" ? provider : "",
            account:
              typeof target.label === "string" && target.label.trim().length > 0
                ? target.label.trim()
                : "",
            fingerprint: resolveTargetFingerprint(target) ?? "",
          });

          if (preContentTransportRecovery && signal?.aborted)
            return errorResponse(499, "Client disconnected");
          rrEvents.attempt();
          // A later account is a fallback: its log row says so too, not only the headers.
          const result = await Promise.race([
            runAsAnswerFallback(offset > 0 ? { fallback: "combo-step", attempts: offset } : null, () =>
              handleSingleModel(attemptBody, modelStr, {
                ...targetForAttempt,
                emptyTurnConnectionId,
                effectiveComboStrategy: "round-robin",
                failoverBeforeRetry: config.failoverBeforeRetry,
              })
            ),
            rrSafetyPromise,
          ]);
          if (preContentTransportRecovery && signal?.aborted) {
            releaseRejectedQualityResponse(result, result);
            return errorResponse(499, "Client disconnected");
          }
          if (rrExpired) return result; // the safety timer won: stop everything

          // Quota-aware scheduling (opt-in, the same env gate as the pre-request check): reserve
          // the estimated budget of this dispatch. Best-effort; never breaks the request.
          if (
            process.env.TROUTEAI_QUOTA_AWARE_ROUTING === "1" &&
            target.connectionId &&
            attemptBody &&
            typeof attemptBody === "object"
          ) {
            try {
              const { reserveQuota } = await import("../../../src/lib/quota/quotaScheduler.ts");
              reserveQuota(target.connectionId, modelStr, attemptBody as Record<string, unknown>, {
                tokenLimit: await resolveTargetTokenLimit(target),
              });
            } catch {
              // best-effort only
            }
          }

          // Success — validate response quality before returning
          if (result.ok) {
            const rrClone = cloneForQuality(result);
            const quality = await validateResponseQuality(
              rrClone,
              clientRequestedStream,
              log,
              config.responseValidation,
              preContentTransportRecovery ? signal : null,
              await isTrustedEmptyTurn(provider, result, targetForAttempt.connectionId),
              preContentTransportRecovery,
              {
                holdReasoning: comboStepHoldsReasoning(
                  target.provider,
                  visitOrder.length > 0 || busyTargets.size > 0
                ),
              }
            );
            releaseQualityClone(rrClone, result, quality);
            if (preContentTransportRecovery && signal?.aborted) {
              void quality.clonedResponse?.body?.cancel().catch(() => {});
              releaseRejectedQualityResponse(rrClone, result);
              return errorResponse(499, "Client disconnected");
            }
            encounteredTransportReadFailure ||=
              quality.upstreamFailure?.transportReadFailure === true;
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
                `${modelStr} returned 200 but failed quality check: ${quality.reason}; ` +
                  `detector=combo-quality native=${JSON.stringify(getEmptyTurnDiagnostics(result))}`
              );
              // A second account that refuses the same request: the request is refused, the
              // model's other accounts are skipped and the first refusal is the answer.
              if (
                quality.refused &&
                noteRefusedAccount(
                  refusedAccounts,
                  requestScopedReplayKey(modelStr),
                  refusedAccountKey(selectedConnectionIdOf(result), target.connectionId, offset)
                )
              ) {
                rejectedModelKeys.add(requestScopedReplayKey(modelStr));
                log.warn("COMBO-RR", requestRefusedLine(modelStr));
              }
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
              rrEvents.failed(
                `Quality: ${quality.reason}`,
                Date.now() - startTime,
                selectedConnectionIdOf(result)
              );
              // An in-stream provider safety stop is terminal for the whole combo.
              if (isProviderSafetyStreamFailure(quality)) {
                recordComboRequest(combo.name, modelStr, {
                  success: false,
                  latencyMs: Date.now() - startTime,
                  fallbackCount,
                  strategy: "round-robin",
                  target: toRecordedTarget(target),
                });
                return qualityValidationFailure(quality).response;
              }
              if (emptyStreamSiblingRecovery && quality.upstreamFailure?.emptyContent) {
                const emptyContentRetry = retryEmptyContent({
                  response: new Response(null, {
                    status: quality.upstreamFailure.status,
                    headers: result.headers,
                  }),
                  errorText:
                    quality.upstreamFailure.message ||
                    quality.reason ||
                    "Provider returned empty content",
                  modelStr,
                  retry,
                  target,
                });
                emptyTurnConnectionId = emptyContentRetry.connectionId;
                if (emptyContentRetry.shouldRetry) continue;
                if (lastStatus !== null) stepStatuses.push(lastStatus);
                roundEndedOtherwise = true;
                setAside.set(modelIndex, { key: semaphoreKey, until: null });
                break;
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
              const qualityFailure = classifyQualityFailure(quality);
              if (qualityFailure.requestScoped)
                rejectedModelKeys.add(requestScopedReplayKey(modelStr));
              lastError = `Upstream response failed quality validation: ${quality.reason}`;
              lastStatus = qualityFailure.status;
              rrOutcomes.push({
                model: modelStr,
                status: qualityFailure.status,
                error: quality.reason || "upstream response failed quality validation",
                kind: qualityFailure.kind,
              });
              if (
                handlePreContentStreamRetry(quality, retry, { maxRetries, signal, log }, modelStr)
              )
                continue;
              stepStatuses.push(qualityFailure.status);
              roundEndedOtherwise = true;
              setAside.set(modelIndex, { key: semaphoreKey, until: null });
              if (offset > 0) fallbackCount++;
              break; // move to next model
            }
            // Opt-in: a quality-valid 200 that narrates instead of calling the next tool moves on;
            // it is held and sent when no later account answers.
            if (
              await isAgenticStallComboAttempt({
                body,
                result,
                modelStr,
                hasNextTarget: visitOrder.length > 0 || busyTargets.size > 0,
                log,
              })
            ) {
              log.warn("COMBO-RR", `${modelStr} ${AGENTIC_STALL_COMBO_REASON}`);
              rrEvents.failed(AGENTIC_STALL_COMBO_REASON, Date.now() - startTime);
              recordComboRequest(combo.name, modelStr, {
                success: false,
                latencyMs: Date.now() - startTime,
                fallbackCount,
                strategy: "round-robin",
                target: toRecordedTarget(target),
              });
              recordedAttempts++;
              lastError = AGENTIC_STALL_COMBO_REASON;
              lastStatus = 502;
              stepStatuses.push(502);
              rrOutcomes.push(agenticStallOutcome(modelStr));
              holdAttemptResponse(heldAttempt, result);
              roundEndedOtherwise = true;
              setAside.set(modelIndex, { key: semaphoreKey, until: null });
              if (offset > 0) fallbackCount++;
              break; // move to next model
            }
            const latencyMs = Date.now() - startTime;
            log.info(
              "COMBO-RR",
              `${modelStr} succeeded (${latencyMs}ms, ${fallbackCount} fallbacks)`
            );
            rrEvents.succeeded(latencyMs, selectedConnectionIdOf(result));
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
              // Accounts that refused what this one answered: evidence for their cooldown.
              void noteRefusalsAnsweredElsewhere({
                provider,
                model: rawModel,
                answeringConnectionId: effectiveConnectionId,
                refusedConnectionIds: refusedAccountsOf(
                  refusedAccounts,
                  requestScopedReplayKey(modelStr)
                ),
                log,
              });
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
              recordProviderSuccess(
                provider,
                effectiveConnectionId || undefined,
                { providerProbeSettled: isProviderProbeResponse(result) },
                log
              );
            }

            // Advance past the target that ACTUALLY served, in the rotation's own list (exact
            // entry first; an affinity-expanded step@account maps back to its step). The read
            // side applies `% initialTargets.length`, so servedIndex + 1 is correct.
            const servedIndex = findSameStepIndex(initialTargets, target);
            if (stickyRoundRobinEnabled) {
              const servedStep = initialTargets[servedIndex] ?? target;
              recordStickyRoundRobinSuccess(combo.name, servedStep, stickyLimit, initialTargets);
            } else if (servedIndex !== startIndex % initialTargets.length) {
              // Only another target than the scheduled one needs the correction: the scheduled
              // one was already counted at request start, and writing an absolute index here
              // would rewind the pointer past any request that started and finished meanwhile.
              rrCounters.set(combo.name, servedIndex >= 0 ? servedIndex + 1 : counter + 1);
            }

            // (re)record the sticky binding so the next turn re-pins (prompt-cache).
            if (_rrSessionSticky.messageHash) {
              const stickyConn = effectiveConnectionId || target.connectionId;
              if (keyedByResponse) {
                // A Responses turn is keyed by the answer it follows; its own answer's id takes
                // over below, so the old one is dropped and a conversation holds one pin.
                clearStickyBinding(_rrSessionSticky.messageHash);
              } else if (stickyConn) {
                const movedFrom = recordStickyBinding(
                  _rrSessionSticky.messageHash,
                  stickyConn,
                  combo.name
                );
                if (movedFrom) {
                  log.info(
                    "COMBO-RR",
                    `Conversation moved from account ${movedFrom.slice(0, 8)} to ${stickyConn.slice(0, 8)} (its account could not answer); its prompt prefix is paid once more on the new account`
                  );
                }
              }
            }

            if (provider) {
              void recordLkgpPin({
                comboName: combo.name,
                executionKey: target.executionKey,
                comboId: combo.id,
                provider,
                connectionId: effectiveConnectionId || undefined,
                log,
                tag: "COMBO-RR",
              });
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
                  recordStickyBinding(responseKey(id), servedConnection, combo.name)
                )
              : answered;
          }

          // Extract error info
          let errorText = result.statusText || "";
          let retryAfter: ComboRetryAfter | null = null;
          let errorBody: ComboErrorBody = null;
          let bodyText = "";
          try {
            const cloned = result.clone();
            try {
              const text = await cloned.text();
              bodyText = text;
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
              logRetryHintUnreadable(log, "COMBO-RR", modelStr, result.status, "unparseable body");
            }
          } catch {
            logRetryHintUnreadable(log, "COMBO-RR", modelStr, result.status, "clone failed");
          }
          // Process-wide shedding is terminal, not a target failure. Preserve the
          // original body/headers and leave health, semaphore cooldown and pins alone.
          if (isLocalProcessPressureResponse(result, errorBody)) {
            rrEvents.failed(
              errorText || `HTTP ${result.status}`,
              Date.now() - startTime,
              selectedConnectionIdOf(result)
            );
            return result;
          }
          retryAfter ||= readProseRetryAfter(bodyText);

          if (result.status === 499) {
            log.info(
              "COMBO-RR",
              `Client disconnected (499) during ${modelStr} — stopping combo loop`
            );
            rrEvents.failed("Client disconnected", Date.now() - startTime);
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

          if (isProviderCircuitOpenResult(result, errorText)) {
            rrEvents.failed(
              errorText || `HTTP ${result.status}`,
              Date.now() - startTime,
              selectedConnectionIdOf(result)
            );
            const circuitRefusal = recordLocalCircuitRefusal({
              comboName: combo.name,
              modelStr,
              result,
              errorText,
              startTime,
              fallbackCount,
              strategy: "round-robin",
              target,
            });
            recordedAttempts++;
            lastError = circuitRefusal.error;
            lastStatus = circuitRefusal.status;
            stepStatuses.push(circuitRefusal.status);
            rrOutcomes.push(circuitRefusal.outcome);
            roundEndedOtherwise = true;
            setAside.set(modelIndex, { key: semaphoreKey, until: null });
            if (offset > 0) fallbackCount++;
            break;
          }

          if (emptyStreamSiblingRecovery && isEmptyContentResponse(result, errorBody)) {
            const emptyContentRetry = retryEmptyContent({
              response: result,
              errorText,
              modelStr,
              retry,
              target,
            });
            emptyTurnConnectionId = emptyContentRetry.connectionId;
            if (emptyContentRetry.shouldRetry) continue;
            if (lastStatus !== null) stepStatuses.push(lastStatus);
            roundEndedOtherwise = true;
            setAside.set(modelIndex, { key: semaphoreKey, until: null });
            break;
          }
          const isStreamReadinessFailure =
            (result.status === 502 || result.status === 504) &&
            isStreamReadinessFailureErrorBody(errorBody);
          const isStreamEarlyEof = isEarlyEofResponse(result, errorBody);

          // A local per-API-key policy 429 (token limit, budget) must not cool shared accounts.
          const isTokenLimitBreach =
            result.status === 429 && isLocalKeyPolicyBreachErrorBody(errorBody);

          if (isLocalQueueCapacityErrorBody(errorBody)) {
            log.info(
              "COMBO-RR",
              `Local rate-limit queue capacity reached for ${modelStr} — returning without upstream fallback`
            );
            rrEvents.failed(errorText || "Local queue full", Date.now() - startTime);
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
            isScopedFailure(result, errorText, structuredError) ||
            (result.status === 403 && isClaudeRequestScopedError(provider, 403, errorText));
          const fallbackResult = checkFallbackError(
            result.status,
            errorText,
            0,
            null,
            provider,
            result.headers,
            profile,
            structuredError,
            null,
            await resolveComboDailyReset(provider)
          );
          const { cooldownMs } = fallbackResult;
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
          const targetFailure = applyComboTargetExhaustion(target, {
            result,
            fallbackResult,
            errorText,
            rawModel: parseModel(modelStr).model || modelStr,
            isTokenLimitBreach,
            allAccountsRateLimited: isAllAccountsRateLimited,
            requestScopedFailure: scopedFailure,
            sets: { exhaustedProviders, exhaustedConnections, transientRateLimitedProviders },
            log,
            tag: "COMBO-RR",
            exhaustedLogLevel: "debug",
            structuredError,
            pinnedConnectionId: target.connectionId ?? null,
          });
          const {
            target: targetWithConnection,
            providerExhausted,
            isModelScopedClaudeQuota,
            effectiveTargetCooldownMs: targetCooldownMs,
          } = targetFailure;
          if (
            providerExhausted ||
            exhaustedConnections.has(`${provider}:${targetWithConnection.connectionId}`) ||
            (provider && exhaustedProviders.has(provider))
          ) {
            clearLkgpOnce(target);
          }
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
              globalAttempts < maxGlobalAttempts
            ) {
              stayForMs = Math.max(100, refusal.nextAt - now + 50);
            }
          }
          // An answer about the request itself (refused by the gateway before sending, or an
          // upstream 400, 413 or 422 that is not about the model or its context) goes to the client
          // at once: no other account would answer it differently, and the conversation keeps its
          // account and its pin. A Claude 403 that is not about the account goes on to the next
          // account (it may be allowed there), without a cooldown or a lockout of this one.
          const aboutTheRequest =
            result.headers?.get?.("x-trouteai-request-fault") === "1" ||
            ([400, 413, 422].includes(result.status) &&
              !isContextOverflow400(errorText) &&
              !isParamValidation400(errorText) &&
              !isModelScoped400(errorText));
          // "Too long" from a combo whose targets are all this model, on a provider whose every
          // account has the same window (SAME_WINDOW_ON_EVERY_ACCOUNT): every other account
          // would say the same. A combo with another model, or another provider, keeps going:
          // that model or account may have a larger window.
          const tooLongForEveryTarget =
            isTooLongOnEveryAccount(provider, result.status, errorText) &&
            filteredTargets.every((other) => other.modelStr === modelStr);
          if (aboutTheRequest || tooLongForEveryTarget) {
            rrEvents.failed(
              errorText || `HTTP ${result.status}`,
              Date.now() - startTime,
              selectedConnectionIdOf(result)
            );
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
            targetCooldownMs > 0
          ) {
            // A rate limit pauses the account's slots until its own reset, not the longer generic
            // cooldown: the slots are free again the moment the account takes requests again.
            const slotPauseMs = Math.min(targetCooldownMs, SLOT_PAUSE_MAX_MS);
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
            (!scopedFailure || isAccountSemaphoreCapacityFailure(structuredError)) &&
            [408, 429, 500, 502, 503, 504].includes(result.status);
          // An explicit failover preference applies only while another account remains.
          const hasNextRrTarget = visitOrder.length > 0 || busyTargets.size > 0;
          if (
            retry < maxRetries &&
            isTransient &&
            !refusal &&
            !providerExhausted &&
            !isModelScopedClaudeQuota &&
            !retryAfterOutlastsRetry(result, retryDelayMs) &&
            (!config.failoverBeforeRetryExplicit || !hasNextRrTarget)
          ) {
            continue;
          }

          // Done with this model
          rrEvents.failed(
            errorText || `HTTP ${result.status}`,
            Date.now() - startTime,
            selectedConnectionIdOf(result)
          );
          // Nothing else clears a pin left by a request-scoped failure class (a stream-readiness
          // time-out, for one).
          clearLkgpOnce(target);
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
          rrOutcomes.push({
            model: modelStr,
            status: result.status,
            error: errorText || String(result.status),
            kind: classifyComboOutcome(result.status, errorText),
            code: structuredError?.code,
          });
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
          log.warn("COMBO-RR", `${modelStr} failed, trying next model`, {
            status: result.status,
            errorBody: redactConnectionLabel(errorText),
          });

          if (
            resilienceSettings.providerCooldown.enabled &&
            provider &&
            provider !== "unknown" &&
            !scopedFailure &&
            !highLoad &&
            !isModelScopedClaudeQuota &&
            !(emptyStreamSiblingRecovery && isStreamEarlyEof) &&
            !(
              (result.status === 500 || result.status === 429) &&
              hasPerModelQuota(provider, parseModel(modelStr).model || modelStr)
            ) &&
            // A failure raised by our own shutdown must not cool the provider down for every
            // later request. The drain flag is read live on every call.
            !isDraining()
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
            await waitForCooldownAwareRetry(fallbackWaitMs, signal);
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
    // A slot the queue handed over goes back on every way out of the loop, a throw included;
    // the throw itself goes on to the caller, which answers it as an error.
    grantedSlot?.release();
    grantedSlot = null;
    if (rrLoopSafetyTimer) {
      clearTimeout(rrLoopSafetyTimer);
      rrLoopSafetyTimer = null;
    }
  }

  // The safety timer fired between attempts: the time-out answer, not the generic one.
  if (rrExpired) {
    return errorResponse(
      504,
      `Round-robin combo exceeded ${rrLoopSafetyMs}ms without a terminal response`
    );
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
      if (!compatFallbackResult.ok) return compatFallbackResult;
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
    // No account was asked: which quota windows held accounts back goes along with the sentence.
    const quotaSkip =
      recordedAttempts === 0 ? formatQuotaSkipMessage(collectQuotaWindowExclusions(filteredTargets)) : "";
    return new Response(
      JSON.stringify({
        error: {
          message: [noFreeAccountMessage(rrSkipTally), quotaSkip ? `(${quotaSkip})` : ""]
            .filter(Boolean)
            .join(" "),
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
