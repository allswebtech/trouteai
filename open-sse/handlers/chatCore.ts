import { kiroOpenAIBodyWithOriginalToolNames } from "../translator/response/kiro-to-openai.ts";
import { isMonthlyQuotaRefusal } from "../services/monthlyQuota.ts";
import { resolveChatCoreRequestSetup } from "./chatCore/requestSetup.ts";
import { buildFailureUsageRecord } from "./chatCore/failureUsage.ts";
import {
  extractSystemRoleMessages,
  keepsMidConversationSystem,
} from "./chatCore/claudeSystemRole.ts";
export { extractSystemRoleMessages } from "./chatCore/claudeSystemRole.ts";
import { checkIdempotencyCache } from "./chatCore/idempotency.ts";
import { checkSemanticCache } from "./chatCore/semanticCache.ts";
import {
  shouldDefaultAllowClassifier,
  buildDefaultAllowClaudeMessage,
} from "./chatCore/claudeClassifierCompat.ts";
import { applyClientUsageBuffer } from "./chatCore/clientUsageBuffer.ts";
import { dropBillingLine, shouldDropBillingLine } from "./chatCore/claudeBillingLine.ts";
import { noteMissingModel } from "../services/missingModel.ts";
import { buildPostCallGuardrailContext } from "./chatCore/postCallGuardrailContext.ts";
import { semanticCacheParams, storeSemanticCacheResponse } from "./chatCore/semanticCacheStore.ts";
import { buildNonStreamingResponseHeaders } from "./chatCore/nonStreamingResponseHeaders.ts";
import { buildNonStreamingJsonResponse } from "./chatCore/nonStreamingJsonResponse.ts";
import { enforceOutputTokenBudget } from "./chatCore/outputTokenBudget.ts";
import {
  inputPlusMaxTokensMessage,
  isClearlyOverContextLimit,
  MIN_OUTPUT_ROOM_TOKENS,
  promptTooLongMessage,
} from "../utils/contextOverflowError.ts";
import { estimateRequestInputTokens } from "../services/requestTokenEstimate.ts";
import { maybeConvertJsonBodyToSse } from "./chatCore/jsonBodyToSse.ts";
import { assembleStreamingResponseHeaders } from "./chatCore/streamingResponseHeaders.ts";
import { storeStreamingSemanticCacheResponse } from "./chatCore/streamingSemanticCacheStore.ts";
import { assembleStreamingPipeline } from "./chatCore/streamingPipeline.ts";
import { sanitizeChatRequestBody } from "./chatCore/sanitization.ts";
import {
  getHeaderValueCaseInsensitive,
  isNoMemoryRequested,
  resolveCompressionHeader,
  isStripReasoningRequested,
} from "./chatCore/headers.ts";
import { markCodexScopeRateLimited } from "./chatCore/codexFailover.ts";
import { isCodexOriginatedHeaders } from "../config/codexIdentity.ts";
import { trackDevice, extractIpFromHeaders } from "../services/deviceTracker.ts";
import { getCombosCached } from "./chatCore/comboContextCache.ts";
export { clearCombosCache, clearUpstreamProxyConfigCache } from "./chatCore/comboContextCache.ts";
import {
  resolveAccountSemaphoreKey,
  resolveAccountSemaphoreMaxConcurrency,
  buildClaudePromptCacheLogMeta,
} from "./chatCore/executorHelpers.ts";
import {
  shouldUseNativeCodexPassthrough,
  redactPassthroughThinkingSignatures,
  isClaudeCodeSemanticPassthroughRequest,
  isClaudeCodeClientRequest,
  stripUnpairedClaudeClientFields,
} from "./chatCore/passthroughHelpers.ts";
import { recoverAnthropicThinkingSignature } from "./chatCore/thinkingSignatureRecovery.ts";
import {
  buildStreamingResponseHeaders,
  materializeDeduplicatedExecutionResult,
  stripNextMiddlewareControlHeaders,
  stripStaleForwardingHeaders,
} from "./chatCore/responseHeaders.ts";
import {
  forwardDashboardEventToLiveWs,
  maybeSyncClaudeExtraUsageState,
} from "./chatCore/telemetryHelpers.ts";
// Re-export the previously inline-defined helpers so existing importers of these
// symbols from chatCore.ts (tests, sibling modules) keep resolving after the split.
export {
  shouldUseNativeCodexPassthrough,
  redactPassthroughThinkingSignatures,
  isClaudeCodeSemanticPassthroughRequest,
  buildStreamingResponseHeaders,
  stripStaleForwardingHeaders,
};
import { CORS_HEADERS } from "../utils/cors.ts";
import { checkHeapPressureGuard } from "../utils/heapPressure.ts";
import { normalizeHeaders } from "../utils/headers.ts";
import { resolveChatCoreRequestFormat } from "./chatCore/requestFormat.ts";
import { resolveChatCoreTargetFormat } from "./chatCore/targetFormat.ts";
import { normalizeClaudeToolsForDispatch } from "./chatCore/claudeToolDefaults.ts";
import { injectSystemPrompt, injectCustomSystemPrompt } from "../services/systemPrompt.ts";
import { translateRequest, needsTranslation } from "../translator/index.ts";
import { FORMATS } from "../translator/formats.ts";
import {
  isClaudeRequestNotAllowed403,
  shouldDisableClaudeToolPrefix,
} from "./chatCore/claudeRequestGates.ts";
import { collectCustomToolNamesForSourceFormat } from "../translator/request/openai-responses/additionalTools.ts";
import { sanitizeKiroTools } from "../utils/kiroSanitizer.ts";
import {
  ensurePassthroughCacheBreakpoints,
  splitMisplacedToolResults,
} from "../translator/helpers/claudeHelper.ts";
import { hoistDeferredToolsForTarget } from "../translator/helpers/claudeDeferredTools.ts";
import { restoreCustomToolCallItems } from "../translator/helpers/responsesCustomToolItems.ts";
import { extractToolSchemaMap } from "../translator/response/openai-responses/toolSchemas.ts";
import { plaintextCollaborationFields } from "../translator/response/openai-responses/collaborationPlaintextMarker.ts";
import { resolveRequestToolIdentity } from "../translator/response/openai-responses/requestToolIdentity.ts";
import { dropForeignServerToolUseBlocks } from "./chatCore/anthropicPassthroughHistory.ts";
import { normalizeOpenAICompatibleTools } from "./chatCore/openAICompatibleTools.ts";
import { stripOutputConfigFormatForCompat } from "./chatCore/outputConfigFormatStrip.ts";
import {
  extractRequestToolMetadata,
  resolveResponseToolNameMap,
} from "./chatCore/requestToolIdentity.ts";
import {
  createSSETransformStreamWithLogger,
  createPassthroughStreamWithLogger,
  COLORS,
  withBodyTimeout,
} from "../utils/stream.ts";
import { ensureStreamReadiness } from "../utils/streamReadiness.ts";
import { resolveSuppressThinkClose, THINKING_MARKER_HEADER } from "../utils/thinkCloseMarker.ts";
import { resolveStreamReadinessTimeout } from "../utils/streamReadinessPolicy.ts";
import { resolveAgentGoalPolicy } from "../utils/agentGoalPolicy.ts";
import { createStreamController } from "../utils/streamHandler.ts";
import * as streamFailure from "../utils/streamFailureFinalization.ts";
import { createSseHeartbeatTransform, shapeForClientFormat } from "../utils/sseHeartbeat.ts";
import {
  addBufferToUsage,
  filterUsageForFormat,
  estimateUsage,
  estimateInputTokens,
} from "../utils/usageTracking.ts";
import {
  refreshWithRetry,
  isUnrecoverableRefreshError,
  runWithOnPersist,
  runWithCasGuard,
} from "../services/tokenRefresh.ts";
import { createRequestLogger } from "../utils/requestLogger.ts";
import { createPreparedRequestLogger, runWithCapture } from "../utils/providerRequestLogging.ts";
import { summarizeToolSources } from "../utils/toolSources.ts";
import { applyResponsesPreviousResponseIdPolicy } from "../utils/responsesStatePolicy.ts";
import { applyClaudeEffortVariant } from "./chatCore/claudeEffortVariant.ts";
import { DEFAULT_THINKING_CLAUDE_SIGNATURE } from "../config/defaultThinkingSignature.ts";
import {
  findUnsupportedContentKinds,
  getStripTypesForProviderModel,
  unsupportedContentMessage,
} from "../services/modelStrip.ts";
import { resolveModelAliasWithKind } from "../services/modelDeprecation.ts";
import {
  combineAnswerFallbackFacts,
  getAnswerFallbackFacts,
} from "../services/answerFallbackContext.ts";
import { normalizeMimoThinking } from "../services/mimoThinking.ts";
import {
  isOpencodeGoProvider,
  stripBooleanReasoning,
} from "../services/opencodeReasoningSanitizer.ts";
import {
  normalizeClaudeAdaptiveThinking,
  normalizeClaudeDisabledThinkingEffort,
} from "../services/claudeAdaptiveThinking.ts";
import { normalizeClaudeHaikuConstraints } from "../services/claudeHaikuConstraints.ts";
import { applyDefaultReasoningEffort } from "../services/defaultReasoningEffort.ts";
import { echoModelInObject } from "../services/responseModelEcho.ts";
import {
  stripGpt5SamplingWhenReasoning,
  stripGpt5ReasoningWhenTools,
} from "../services/gpt5SamplingGuard.ts";
import { getRegistryEntry, getUnsupportedParams, REGISTRY } from "../config/providerRegistry.ts";
import { stripUnsupportedParams } from "./chatCore/unsupportedParamsStrip.ts";
import { checkToolCallingRequiredButUnsupported } from "./chatCore/toolCallingRequiredCheck.ts";
import {
  supportsMaxTokens,
  getResolvedModelCapabilities,
  getExplicitModelOutputCap,
} from "@/lib/modelCapabilities.ts";
import { toPositiveInteger } from "../services/reasoningTokenBuffer.ts";
import { normalizeThinkingForModel } from "@/shared/constants/modelSpecs.ts";
import {
  buildErrorBody,
  createErrorResult,
  parseUpstreamError,
  planUsageHeaders,
  formatProviderError,
  sanitizeErrorMessage,
} from "../utils/error.ts";
import {
  reportMalformed200,
  detectMalformedNonStream,
  describeMalformedNonStream,
} from "../utils/diagnostics.ts";
import {
  checkTokenLimits,
  recordTokenUsage,
} from "@trouteai/open-sse/services/tokenLimitCounter.ts";
import {
  COOLDOWN_MS,
  HTTP_STATUS,
  FETCH_BODY_TIMEOUT_MS,
  PROVIDER_MAX_TOKENS,
  STREAM_IDLE_TIMEOUT_MS,
  STREAM_READINESS_MAX_TIMEOUT_MS,
  STREAM_READINESS_TIMEOUT_MS,
  ANTIGRAVITY_PRE_RESPONSE_TIMEOUT_CODE,
  STREAM_RECOVERY,
  DEFAULT_MAX_TOKENS,
} from "../config/constants.ts";
import { createRecoverableStream, makeContinuationBody } from "../services/streamRecovery.ts";
import {
  resolveResilienceSettings,
  isStreamRecoveryExplicitlyConfigured,
} from "@/lib/resilience/settings";
import {
  classifyProviderError,
  claudeAccountRefusedMessage,
  isClaudeUpstreamProvider,
  PROVIDER_ERROR_TYPES,
  isEmptyContentResponse,
} from "../services/errorClassifier.ts";
import { updateProviderConnection, getProviderConnectionById } from "@/lib/db/providers";
import { wasRefreshTokenRotated } from "@trouteai/open-sse/services/refreshSerializer.ts";
import { connectionHasExtraKeys } from "../services/apiKeyRotator.ts";
import { recordKeyHealthStatus as recordKeyHealthStatusFor } from "./chatCore/keyHealth.ts";
import { getSkillsModelIdForFormat } from "./chatCore/skillsFormat.ts";
import { readNonStreamingResponseBody } from "./chatCore/nonStreamingResponseBody.ts";
import {
  isSemaphoreCapacityError,
  createStreamingErrorResult,
  getUpstreamErrorIdentifier,
} from "./chatCore/streamErrorResult.ts";
import { wrapReadableStreamWithFinalize } from "./chatCore/streamFinalize.ts";
import { buildCacheUsageLogMeta } from "./chatCore/cacheUsageMeta.ts";
import { CACHE_HEADER, cacheHeaderValue } from "../utils/cacheReport.ts";
import { buildExecutorClientHeaders } from "./chatCore/executorClientHeaders.ts";
import { resolveExecutionCredentials as resolveExecutionCredentialsFor } from "./chatCore/executionCredentials.ts";
import { resolveExecutorWithProxy as resolveExecutorWithProxyFor } from "./chatCore/executorProxy.ts";
import type { ClaudeMessage } from "./chatCore/claudeMessageTypes.ts";
import { normalizeClaudeUpstreamMessages as normalizeClaudeUpstreamMessagesFor } from "./chatCore/claudeUpstreamMessages.ts";
import {
  persistAttemptLogs as persistAttemptLogsFor,
  type PersistAttemptLogsArgs,
} from "./chatCore/attemptLogging.ts";
import { stageTrace } from "./chatCore/stageTrace.ts";
import { attachCompressionUsageReceiptAfterAnalytics as attachCompressionUsageReceiptAfterAnalyticsFor } from "./chatCore/compressionUsageReceipt.ts";
import { prepareUpstreamBody } from "./chatCore/upstreamBody.ts";
import { getQuotaScopeLabelForProvider } from "../services/antigravityQuotaFamily.ts";

import {
  getCallLogPipelineCaptureStreamChunks,
  getCallLogPipelineMaxSizeBytes,
} from "@/lib/logEnv";
import { logAuditEvent } from "@/lib/compliance";
import { emit } from "@/lib/events/eventBus";
import { adaptBodyForCompression } from "../services/compression/bodyAdapter.ts";
import { ensureEngineBreakdown } from "../services/compression/engineBreakdown.ts";
import { handleBypassRequest } from "../utils/bypassHandler.ts";
import { saveRequestUsage, trackPendingRequest, appendRequestLog } from "@/lib/usageDb";
import { finalizePendingScope, updatePendingScope } from "@/lib/usage/pendingRequestScope";
import { recordCost } from "@/domain/costRules";
import { applyUnifiedUsageHeaders } from "@/domain/quotaCache";
import { calculateCost } from "@/lib/usage/costCalculator";
import {
  buildClaudePassthroughToolNameMap,
  restoreClaudePassthroughToolNames,
  mergeResponseToolNameMap,
} from "./chatCore/passthroughToolNames.ts";
import { resolveCompressionSettings } from "./chatCore/compressionSettings.ts";
import { isCompressionExcluded } from "../services/compression/exclusions.ts";
import {
  isBuiltinStackedPipeline,
  isStackedCompressionCombo,
  type RuntimeCompressionCombo,
} from "./chatCore/compressionComboPredicates.ts";
import { emitOutputStyleTelemetry } from "./chatCore/outputStyleTelemetry.ts";
import {
  writeCompressionAnalytics,
  writeCompressionSkip,
} from "./chatCore/compressionAnalyticsWrite.ts";
import { runPluginOnRequestHook } from "./chatCore/pluginOnRequest.ts";
import { recordContextEditingTelemetryHook } from "./chatCore/contextEditingTelemetry.ts";
import { recordCompressionCacheStats } from "./chatCore/compressionCacheStats.ts";
import { writeCavemanOutputAnalytics } from "./chatCore/cavemanOutputAnalytics.ts";
import { scheduleQuotaShareConsumption } from "./chatCore/quotaShareConsumption.ts";
import { runPluginOnResponseHook } from "./chatCore/pluginOnResponse.ts";
import { scheduleStreamingQuotaShareConsumption } from "./chatCore/streamingQuotaShare.ts";
import { recordStreamingUsageStats } from "./chatCore/streamingUsageStats.ts";
import { recordStreamingCost } from "./chatCore/streamingCost.ts";
import {
  appendNonStreamingSseTerminalSignal,
  type NonStreamingSseTerminalState,
} from "./chatCore/nonStreamingSse.ts";
import { parseNonStreamingResponseBody } from "./chatCore/nonStreamingResponseParse.ts";
import { unwrapClinepassEnvelope } from "../utils/clinepassEnvelope.ts";
import { recordNonStreamingUsageStats } from "./chatCore/nonStreamingUsageStats.ts";
import {
  createBodyTimeoutError,
  readStreamChunkWithTimeout,
  computeBillableTokens,
  normalizeExecutorResult,
  executeWithUpstreamStartTimeout,
} from "./chatCore/upstreamTimeouts.ts";
import { getModelNormalizeToolCallId, getModelPreserveOpenAIDeveloperRole } from "@/lib/localDb";
import { getProviderCredentials, extractSessionAffinityKey } from "@/sse/services/auth";
import { deleteSessionAccountAffinity } from "@/lib/db/sessionAccountAffinity";
import { getCacheControlSettings } from "@/lib/cacheControlSettings";
import { guardrailRegistry } from "@/lib/guardrails";
import {
  shouldPreserveCacheControl,
  resolveConnectionCacheOverride,
  isClaudeCodeClient,
} from "../utils/cacheControlPolicy.ts";
import { getCachedSettings } from "@/lib/db/readCache";
import { applyCodexGlobalFastServiceTier } from "@/lib/providers/codexFastTier";
import { buildUpstreamHeadersForExecute as buildUpstreamHeadersForExecuteFor } from "./chatCore/upstreamExecuteHeaders.ts";
import {
  resolveEffectiveServiceTier as resolveEffectiveServiceTierFor,
  resolveReportedServiceTier as resolveReportedServiceTierFor,
  type EffectiveServiceTier,
} from "./chatCore/serviceTier.ts";
import {
  buildReasoningCacheScope,
  cacheReasoningFromAssistantMessage,
} from "../services/reasoningCache.ts";
import { plainTurnReasoningHistory } from "./chatCore/reasoningReplayWrite.ts";
import { sanitizeOpenAITool } from "../services/toolSchemaSanitizer.ts";
import { isCompactResponsesEndpoint } from "../executors/codex.ts";
import { buildCodexQuotaPersistence } from "./chatCore/codexQuota.ts";
import { invalidateCodexQuotaCache } from "../services/codexQuotaFetcher.ts";
import { translateNonStreamingResponse } from "./responseTranslator.ts";
import { unwrapClineNonStreamingEnvelope } from "./chatCore/clineResponseEnvelope.ts";
import { extractUsageFromResponse } from "./usageExtractor.ts";
import {
  sanitizeOpenAIResponse,
  sanitizeResponsesApiResponse,
  shouldParseTextualReasoningTags,
} from "./responseSanitizer.ts";
import {
  withRateLimit,
  updateFromHeaders,
  updateFromResponseBody,
  initializeRateLimits,
} from "../services/rateLimitManager.ts";
import {
  acquire as acquireAccountSemaphore,
  markBlocked as markAccountSemaphoreBlocked,
} from "../services/accountSemaphore.ts";
import { lockModel, lockModelIfPerModelQuota } from "../services/accountFallback.ts";
import {
  generateSignature,
  getCachedResponse,
  setCachedResponse,
  isCacheableForRead,
  isCacheableForWrite,
} from "@/lib/semanticCache";
import { saveIdempotencyWithConfiguredWindow } from "@/lib/idempotencyLayer";
import {
  isModelUnavailableError,
  getNextFamilyFallback,
  isContextOverflowError,
  isModelFamilyFallbackEnabled,
  findLargerContextModel,
  getModelFamily,
} from "../services/modelFamilyFallback.ts";
import { computeRequestHash, deduplicate, shouldDeduplicate } from "../services/requestDedup.ts";
import {
  compressContext,
  estimateTokens,
  getTokenLimit,
  getComboTargetTokenLimit,
  isModelSpecificTokenLimit,
  resolveComboContextLimit,
} from "../services/contextManager.ts";
import { resolveBackgroundTaskRedirect } from "./chatCore/backgroundRedirect.ts";
import type {
  CompressionConfig,
  CompressionPipelineStep,
  CompressionResult,
} from "../services/compression/types.ts";
import { generateSessionId } from "../services/sessionManager.ts";
import { prepareWebSearchFallbackBody } from "../services/webSearchFallback.ts";
import { prepareWebFetchFallbackBody } from "../services/webFetchInterception.ts";
import { resolveInterceptSearch, resolveInterceptFetch } from "@/lib/db/interceptionRules";
import {
  resolveExplicitStreamAlias,
  resolveStreamFlag,
  stripMarkdownCodeFence,
} from "../utils/aiSdkCompat.ts";
import { generateRequestId } from "@/shared/utils/requestId";
import { isLocalStreamLifecycleError } from "@/shared/utils/circuitBreaker";
import { handleToolCallExecution } from "@/lib/skills/interception";
import { TROUTEAI_RESPONSE_HEADERS } from "@/shared/constants/headers";
import { getClaudeCodeCompatibleRequestDefaults } from "@/lib/providers/requestDefaults";
import {
  buildClaudeCodeCompatibleRequest,
  isClaudeCodeCompatibleProvider,
  resolveClaudeCodeCompatibleSessionId,
} from "../services/claudeCodeCompatible.ts";
import {
  scopeGeminiThoughtSignatureNamespace,
  setGeminiThoughtSignatureMode,
} from "../services/geminiThoughtSignatureStore.ts";
import { fetchLiveProviderLimits } from "@/lib/usage/providerLimits";
import { isClaudeExtraUsageBlockEnabled } from "@/lib/providers/claudeExtraUsage";
import {
  classifyModelScope429,
  getModelScopeRetryDelayMs,
  isModelScopeProvider,
} from "../services/modelscopePolicy.ts";
import {
  incrementRequestCount,
  incrementTokenUsage,
  isTpmExhausted,
  isRpmExhausted,
} from "../services/geminiRateLimitTracker.ts";

// ── Global memory pressure guard ────────────────────────────────────────
// Prevents OOM by rejecting new requests when V8 heap exceeds threshold.
// Self-healing: no counters to leak, no cleanup needed. The threshold
// auto-calibrates to 85% of the actual V8 heap ceiling (see heapPressure.ts) so
// it tracks --max-old-space-size across 1GB/2GB/large VPS instead of a fixed
// 200MB that sat below the app's own ~260MB baseline and rejected every request.

import { isSmallEnoughForSemanticCache } from "../utils/estimateSize.ts";
import { kiroRefusalFallbackModel } from "../executors/kiro.ts";
import { kiroLoggedUsage } from "../translator/response/kiro-to-claude.ts";
import {
  ImageInputError,
  inlineRemoteImages,
  modelCannotSeeMessage,
  requestHasImageInput,
} from "../utils/imageInput.ts";

/**
 * Core chat handler - shared between SSE and Worker
 * Returns { success, response, status, error } for caller to handle fallback
 * @param {object} options
 * @param {object} options.body - Request body
 * @param {object} options.modelInfo - { provider, model }
 * @param {object} options.credentials - Provider credentials
 * @param {object} options.log - Logger instance (optional)
 * @param {function} options.onCredentialsRefreshed - Callback when credentials are refreshed
 * @param {function} options.onRequestSuccess - Callback when request succeeds (to clear error status)
 * @param {function} options.onDisconnect - Callback when client disconnects
 * @param {string} options.connectionId - Connection ID for usage tracking
 * @param {object} options.apiKeyInfo - API key metadata for usage attribution
 * @param {string} options.userAgent - Client user agent for caching decisions
 * @param {string} options.comboName - Combo name if this is a combo request
 * @param {string} options.comboStrategy - Combo routing strategy (e.g., 'priority', 'cost-optimized')
 * @param {boolean} options.isCombo - Whether this request is from a combo
 * @param {string} options.connectionId - Connection ID for settings lookup
 */

// extractSystemRoleMessages extracted to chatCore/claudeSystemRole.ts; re-exported above so
// existing importers keep resolving it from here.

export async function handleChatCore({
  body,
  modelInfo,
  credentials,
  log,
  onCredentialsRefreshed,
  onRequestSuccess,
  onStreamFailure,
  onDisconnect,
  clientRawRequest,
  connectionId,
  apiKeyInfo = null,
  userAgent,
  comboName,
  comboStrategy = null,
  isCombo = false,
  routingComboId = null,
  comboStepId = null,
  comboExecutionKey = null,
  cachedSettings = null,
  skipUpstreamRetry = false,
  createPiiTransform = null,
  correlationId = null,
  modelPinned = false,
}) {
  let { provider, model, extendedContext } = modelInfo;
  // ── Memory pressure guard ────────────────────────────────────────────
  // Reject early if V8 heap is already near the 256MB limit. Prevents
  // cascading OOM when many large-context requests arrive concurrently.
  try {
    const heapUsedMB = process.memoryUsage().heapUsed / (1024 * 1024);
    const heapGuard = checkHeapPressureGuard(heapUsedMB);
    if (heapGuard) return heapGuard;
  } catch {
    /* memoryUsage() never throws */
  }

  // Per-request model-routing metadata (first extracted slice of the request-setup phase).
  const { apiFormat, customModelTargetFormat, requestedModel } = resolveChatCoreRequestSetup(
    modelInfo,
    body,
    model
  );
  // The model string the client sent. `body.model` is already the routed `provider/model`
  // here (inside a combo: the step), so the client's own string comes from the raw request.
  const rawClientModel = (clientRawRequest as { body?: { model?: unknown } } | null)?.body?.model;
  const clientModel =
    typeof rawClientModel === "string" && rawClientModel.trim() ? rawClientModel : requestedModel;
  // Why this answer may not come from the model that was asked for (X-TRouteAI-Fallback), how
  // many failed attempts came before it, and the model that answered when a step of this
  // handler changed it.
  const answerFallbacks: string[] = [];
  let answerFallbackAttempts = 0;
  // Facts of the layers around this attempt (combo step, global, emergency), read now because
  // stream callbacks run outside the request store. Headers get them from those layers; the
  // log row and the end-of-stream metadata get them from here.
  const outerAnswerFallback = getAnswerFallbackFacts();
  const currentAnswerFallback = () =>
    combineAnswerFallbackFacts(
      { fallback: answerFallbacks.join(", "), attempts: answerFallbackAttempts },
      outerAnswerFallback
    );
  let answeringModelOverride = "";
  const isModelScope = () => isModelScopeProvider(provider, credentials?.providerSpecificData);
  const startTime = Date.now();
  // Per-request trace id + checkpoint helper. Lets us see exactly which await
  // a hung request was sitting on in `[STAGE_TRACE]` log lines. Uses crypto RNG
  // (not Math.random) purely to satisfy CodeQL js/insecure-randomness — this id
  // is a log-correlation token, not a security secret.
  const traceId = globalThis.crypto.randomUUID().slice(0, 6);

  // Emit request.started event for real-time dashboard
  setImmediate(() => {
    emit("request.started", {
      id: traceId,
      model: model || "unknown",
      provider: provider || "unknown",
      timestamp: startTime,
      comboName: comboName || undefined,
    });
  });
  const traceEnabled = process.env.TROUTEAI_TRACE === "true" || process.env.DEBUG === "true";
  // Stage trace extracted to chatCore/stageTrace.ts; bind the per-request inputs once so the
  // call sites stay byte-identical.
  const trace = (label: string, extra?: Record<string, unknown>) =>
    stageTrace(label, extra, { traceEnabled, startTime, traceId, log });
  const getCurrentConnectionId = () => {
    const credentialConnectionId =
      typeof credentials?.connectionId === "string" && credentials.connectionId.trim().length > 0
        ? credentials.connectionId.trim()
        : null;
    return credentialConnectionId || connectionId || null;
  };
  let tokensCompressed: number | null = null;
  body = injectSystemPrompt(body);
  // ── Per-endpoint custom system prompt ──
  // Reads from cachedSettings if available (passed in from combo/chat layer)
  // to avoid an extra DB read on the hot path. Falls through to getCachedSettings()
  // only when this function is called outside the normal chat dispatch.
  {
    const _s = cachedSettings ?? (await getCachedSettings());
    if (
      _s.customSystemPromptEnabled === true &&
      typeof _s.customSystemPrompt === "string" &&
      _s.customSystemPrompt
    ) {
      body = injectCustomSystemPrompt(body as Record<string, unknown>, _s.customSystemPrompt);
      log?.debug?.("CUSTOMSP", "custom system prompt injected");
    }
  }
  // ── Plugin onRequest hook ──
  // Dynamic import cached by Node.js after first call — minimal overhead
  const pluginGate = await runPluginOnRequestHook({
    requestId: traceId,
    body,
    model,
    provider,
    apiKeyInfo,
    log,
  });
  if (pluginGate.blocked) {
    return {
      success: false,
      status: 403,
      // Label the source: this 403 is our own policy decision, not the provider
      // rejecting us. Unlabelled, it is indistinguishable from a real upstream 403
      // and gets the connection banned. Matches the type already sent to the client
      // in pluginOnRequest.ts.
      errorType: "plugin_block",
      errorCode: "plugin_block",
      error: "Request blocked by plugin",
      response: pluginGate.response,
    };
  }
  if (pluginGate.body) {
    body = pluginGate.body;
  }
  // Per-API-key device/connection tracking. In-memory only, never blocks the request path.
  if (apiKeyInfo?.id) {
    trackDevice(
      apiKeyInfo.id,
      extractIpFromHeaders(clientRawRequest?.headers ?? null),
      userAgent ?? null
    );
  }
  const agentGoalPolicy = resolveAgentGoalPolicy(body, clientRawRequest?.headers ?? null);
  if (agentGoalPolicy.detected) {
    log?.debug?.(
      "AGENT_GOAL",
      `long-running goal mode enabled: readinessMax=${agentGoalPolicy.readinessMaxTimeoutMs}ms streamRecovery=${agentGoalPolicy.streamRecoveryEnabled}`
    );
  }

  let effectiveServiceTier: EffectiveServiceTier = "standard";
  // Codex service-tier resolvers extracted to chatCore/serviceTier.ts; bind the per-request
  // provider/credentials once and delegate so the existing call sites stay byte-identical.
  const resolveEffectiveServiceTier = (requestBody?: unknown): EffectiveServiceTier =>
    resolveEffectiveServiceTierFor(provider, credentials?.providerSpecificData, requestBody);
  const resolveReportedServiceTier = (
    payload?: unknown,
    maxDepth = 3
  ): EffectiveServiceTier | null => resolveReportedServiceTierFor(provider, payload, maxDepth);
  // Failure usage record building extracted to chatCore/failureUsage.ts; the handler keeps
  // the fire-and-forget save + computes latencyMs, so the call sites stay byte-identical.
  const persistFailureUsage = (statusCode: number, errorCode?: string | null) => {
    saveRequestUsage(
      buildFailureUsageRecord({
        provider,
        model,
        connectionId: getCurrentConnectionId(),
        apiKeyInfo,
        effectiveServiceTier,
        isCombo,
        comboStrategy,
        statusCode,
        errorCode,
        latencyMs: Date.now() - startTime,
        endpoint: endpointPath,
        requestId: traceId,
      })
    ).catch(() => {});
  };

  // Key-health updater extracted to chatCore/keyHealth.ts; bind the per-request log once
  // and delegate so the existing call sites stay byte-identical.
  const recordKeyHealthStatus = (
    status: number,
    creds: Record<string, unknown> | null | undefined,
    transport?: string
  ): void => recordKeyHealthStatusFor(status, creds, log, transport);

  const persistCodexQuotaState = async (headers: Record<string, string> | null, status = 0) => {
    const currentConnectionId = getCurrentConnectionId();
    if (provider !== "codex" || !currentConnectionId || !headers) return;

    try {
      const existingProviderData =
        credentials?.providerSpecificData && typeof credentials.providerSpecificData === "object"
          ? (credentials.providerSpecificData as Record<string, unknown>)
          : {};
      // Pure payload build extracted to chatCore/codexQuota.ts. Returns null when the
      // response carries no quota headers (nothing to persist).
      const built = buildCodexQuotaPersistence({
        headers,
        existingProviderData,
        modelForScope: model || requestedModel || "",
        status,
      });
      if (!built) return;

      if (built.exhaustionLog) {
        log?.debug?.("CODEX", built.exhaustionLog);
      }

      // Invalidate the preflight cache for this connection so the next
      // isModelAvailable check fetches fresh quota data.
      if (status === 429) {
        invalidateCodexQuotaCache(currentConnectionId);
      }

      await updateProviderConnection(currentConnectionId, {
        providerSpecificData: built.nextProviderData,
      });

      credentials.providerSpecificData = built.nextProviderData;
    } catch (err) {
      const errMessage = err instanceof Error ? err.message : String(err);
      log?.debug?.("CODEX", `Failed to persist codex quota state: ${errMessage}`);
    }
  };

  // ── Phase 9.2: Idempotency check ──
  // Resolve the idempotency key once here and reuse it at the Phase 9.2 save site below,
  // rather than re-deriving it. (#3821-review LEDGER-6)
  // A replay answers under the client's own name too; the settings are cached, read once here.
  const idempotencyEchoSettings = cachedSettings ?? (await getCachedSettings());
  const idempotencyEchoModel =
    idempotencyEchoSettings?.echoRequestedModelName !== false &&
    typeof clientModel === "string" &&
    clientModel
      ? clientModel
      : null;
  const { hit: idempotencyHit, idempotencyKey } = await checkIdempotencyCache({
    clientRawRequest,
    provider,
    model,
    echoModel: idempotencyEchoModel,
    requestedModel: typeof clientModel === "string" ? clientModel : null,
    // NEXA fusion-idempotency fix: body.messages feeds the key digest so combo-internal
    // sub-requests (fusion panel + judge re-enter chatCore sharing the client's headers)
    // can never collide on the raw Idempotency-Key/x-request-id header key.
    body,
    effectiveServiceTier,
    startTime,
    log,
    // Two API keys that send the same Idempotency-Key must never share a replay.
    apiKeyId: (apiKeyInfo?.id as string | undefined) ?? null,
  });
  if (idempotencyHit) {
    return idempotencyHit;
  }

  // Inject connectionId into credentials so executors can rotate API keys
  // using providerSpecificData.extraApiKeys (API Key Round-Robin feature)
  if (connectionId && credentials && !credentials.connectionId) {
    credentials.connectionId = connectionId;
  }

  // Endpoint/format resolution extracted to chatCore/requestFormat.ts; pure derivation
  // from the inbound request, destructured so every downstream use stays byte-identical.
  const {
    endpointPath,
    sourceFormat,
    isResponsesEndpoint,
    nativeCodexPassthrough,
    isDroidCLI,
    isOpencodeClient,
    copilotCompatibleReasoning,
    clientResponseFormat,
  } = resolveChatCoreRequestFormat({ clientRawRequest, body, provider, userAgent });
  const responsesInputItems = Array.isArray(body?.input) ? body.input : [];
  const customToolNames = collectCustomToolNamesForSourceFormat(
    sourceFormat,
    FORMATS.OPENAI_RESPONSES,
    body?.tools,
    responsesInputItems
  );

  // Check for bypass patterns (warmup, skip) - return fake response
  const bypassResponse = handleBypassRequest(body, model, userAgent);
  if (bypassResponse) {
    return bypassResponse;
  }

  // ── Claude Code auto-mode classifier compat (opt-in, default "off") ──
  // Claude Code's `--permission-mode auto` sends an internal classifier request that
  // requires the response to START with `<block>no</block>`/`<block>yes</block>`.
  // When a combo/fallback route sends that call to a cheap model returning 200 with
  // empty content, Claude Code fails closed on every gated action. Detect the
  // classifier request and short-circuit with a synthetic ALLOW response, WITHOUT
  // calling the upstream provider. See chatCore/claudeClassifierCompat.ts.
  {
    const classifierSettings = cachedSettings ?? (await getCachedSettings());
    if (
      shouldDefaultAllowClassifier(
        sourceFormat,
        body as Record<string, unknown>,
        classifierSettings.claudeClassifierCompat as string | undefined
      )
    ) {
      log?.warn?.(
        "CHAT",
        `classifier compat=${classifierSettings.claudeClassifierCompat} | short-circuit default-allow`
      );
      return buildDefaultAllowClaudeMessage(requestedModel);
    }
  }

  // Detect source format and get target format
  // Model-specific targetFormat takes priority over provider default

  // ── Background Task Redirection — decision extracted to chatCore/backgroundRedirect.ts
  // redirect is the model downgrade to apply, if any.
  const { redirect: bgRedirect } = resolveBackgroundTaskRedirect({
    body,
    headers: clientRawRequest?.headers,
    model,
  });
  if (bgRedirect) {
    const originalModel = model;
    log?.info?.(
      "BACKGROUND",
      `Background task redirect (${bgRedirect.reason}): ${originalModel} → ${bgRedirect.degradedModel}`
    );
    model = bgRedirect.degradedModel;
    answerFallbacks.push("background");
    if (body && typeof body === "object") {
      body.model = model;
    }

    logAuditEvent({
      action: "routing.background_task_redirect",
      actor: apiKeyInfo?.name || "system",
      target: connectionId || provider || "chat",
      details: {
        original_model: originalModel,
        redirected_to: bgRedirect.degradedModel,
        reason: bgRedirect.reason,
      },
    });
  }

  // Apply custom model aliases (Settings → Model Aliases → Pattern→Target) before routing
  // Custom aliases take priority over built-in and must be resolved here so the
  // downstream getModelTargetFormat() lookup AND the actual provider request use
  // the correct, aliased model ID. Without this, aliases only affect format detection.
  const { model: resolvedModel, kind: aliasKind } = resolveModelAliasWithKind(model);
  // Use resolvedModel for all downstream operations (routing, provider requests, logging)
  let effectiveModel = resolvedModel === model ? model : resolvedModel;
  if (resolvedModel !== model) {
    log?.info?.("ALIAS", `Model alias applied: ${model} → ${resolvedModel}`);
    // another spelling of the same model is not a fallback; a user alias or a successor is
    if (aliasKind !== "spelling") answerFallbacks.push("alias");
    answeringModelOverride = resolvedModel;
  }

  // Effort-variant model ids: the Claude / Claude-Code model picker (e.g. VS Code's
  // "Effort" slider) advertises claude-...-{low,medium,high,xhigh,max}. Anthropic has
  // no such model, so the suffixed id 404s upstream. Strip it back to the real base id
  // (forwarded as the upstream model via finalModelToUpstream below) and surface the
  // level as reasoning_effort so the OpenAI→Claude translator / Claude-Code bridge turn
  // it into Claude thinking/effort config. An explicit client-supplied effort always
  // wins; native Claude passthrough is left untouched (it carries its own `thinking`),
  // and non-thinking base models are cleaned up later by normalizeThinkingForModel().
  // Extracted to chatCore/claudeEffortVariant.ts; mutates body in place and returns the
  // stripped model + an optional log line, keeping behaviour byte-identical.
  {
    const effortVariant = applyClaudeEffortVariant({
      provider,
      effectiveModel,
      body,
      sourceFormat,
    });
    effectiveModel = effortVariant.effectiveModel;
    if (effortVariant.log) {
      log?.info?.("PARAMS", effortVariant.log);
    }
  }

  // Wire target-format resolution extracted to chatCore/targetFormat.ts; `alias` is reused
  // downstream when stripping the alias/ prefix off the upstream model id.
  const { alias, targetFormat } = resolveChatCoreTargetFormat({
    provider,
    resolvedModel,
    apiFormat,
    customModelTargetFormat,
    providerSpecificData: credentials?.providerSpecificData,
  });

  const initialProviderRequest =
    body && typeof body === "object" && !Array.isArray(body)
      ? {
          ...(body as Record<string, unknown>),
          model:
            typeof (body as Record<string, unknown>).model === "string"
              ? (body as Record<string, unknown>).model
              : effectiveModel,
        }
      : body;

  // Track pending requests before slower optional enrichment (settings, logging,
  // compression) so internal usage/runtime counters stay accurate even when
  // upstream never returns response headers.
  // Use credentials.connectionId as a fallback so that requests without an
  // explicit session-level connectionId still register in the pendingRequests map.
  const pendingConnId = connectionId || credentials?.connectionId || null;
  const pendingRequestId =
    trackPendingRequest(model, provider, pendingConnId, true, {
      clientEndpoint: clientRawRequest?.endpoint || "/v1/chat/completions",
      clientRequest: clientRawRequest?.body ?? body,
      providerRequest: initialProviderRequest,
      stage: "registered",
      correlationId,
    }) || generateRequestId();

  // Initialize rate limit settings from persisted DB (once, lazy)
  await initializeRateLimits();

  // Per-model interception rule (src/lib/db/interceptionRules.ts) overrides the
  // native-bypass defaults below when the operator explicitly configured it for this
  // provider/model pair; undefined falls through to the existing bypass logic.
  const interceptSearchOverride = resolveInterceptSearch(provider, effectiveModel);
  const { body: bodyWithWebSearchFallback, fallback: webSearchFallbackPlan } =
    prepareWebSearchFallbackBody(body as Record<string, unknown>, {
      provider,
      sourceFormat,
      targetFormat,
      nativeCodexPassthrough,
      interceptSearchOverride,
    });
  if (webSearchFallbackPlan.enabled) {
    body = bodyWithWebSearchFallback as typeof body;
    log?.info?.(
      "TOOLS",
      `Converted ${webSearchFallbackPlan.convertedToolCount} web_search tool(s) to TRouteAI fallback for ${provider}`
    );
  }
  // interceptFetch — same per-model rule + native-bypass
  // pattern as interceptSearch directly above.
  const interceptFetchOverride = resolveInterceptFetch(provider, effectiveModel);
  const { body: bodyWithWebFetchFallback, fallback: webFetchFallbackPlan } =
    prepareWebFetchFallbackBody(body as Record<string, unknown>, {
      provider,
      sourceFormat,
      targetFormat,
      nativeCodexPassthrough,
      interceptFetchOverride,
    });
  if (webFetchFallbackPlan.enabled) {
    body = bodyWithWebFetchFallback as typeof body;
    log?.info?.(
      "TOOLS",
      `Converted ${webFetchFallbackPlan.convertedToolCount} web_fetch tool(s) to TRouteAI fallback for ${provider}`
    );
  }
  const noLogEnabled = apiKeyInfo?.noLog === true;
  // Consolidate settings reads — fetch once, reuse throughout the request
  const settings = cachedSettings ?? (await getCachedSettings());
  // Another model of the family answers only when the user turned that on.
  const familyFallbackOn = isModelFamilyFallbackEnabled(settings);
  // Opt-in tool-source diagnostics: summarize the request's tool definitions
  // (count + MCP/hosted/client source breakdown + first names) as a single debug line.
  if (settings.logToolSources === true) {
    const toolSummary = summarizeToolSources((body as { tools?: unknown }).tools);
    if (toolSummary) log?.debug?.("TOOLS", toolSummary);
  }
  // Opt-in: echo the client-requested alias/combo name in the response `model`
  // field instead of the upstream model, so strict clients (Claude Desktop) that validate
  // response.model === request.model stop rejecting alias/combo requests with a 401.
  // Always echo it for Codex CLI clients on the Responses API — regardless of the
  // opt-in setting — since the Codex CLI status line/model button reads `response.model`
  // to display the active model + reasoning effort (e.g. `gpt-5.5-xhigh`). Detection is by
  // request headers (originator/User-Agent), not by the routed provider, so it still fires
  // when `codex/gpt-5.5-xhigh` is routed through a combo to a non-codex upstream.
  const isCodexResponsesEcho =
    (isResponsesEndpoint || sourceFormat === FORMATS.OPENAI_RESPONSES) &&
    isCodexOriginatedHeaders(clientRawRequest?.headers);
  // On by default: the answer's `model` is the string the client sent. The setting set to
  // false gives the answering model's id instead (Codex on the Responses API keeps the echo).
  const echoModel =
    (settings.echoRequestedModelName !== false || isCodexResponsesEcho) &&
    typeof clientModel === "string" &&
    clientModel
      ? clientModel
      : null;
  const detailedLoggingEnabled =
    !noLogEnabled &&
    (settings.call_log_pipeline_enabled === true ||
      settings.call_log_pipeline_enabled === "1" ||
      settings.call_log_pipeline_enabled === "true");
  const capturePipelineStreamChunks =
    detailedLoggingEnabled && getCallLogPipelineCaptureStreamChunks();
  const skillRequestId = generateRequestId();
  let compressionAnalyticsWritePromise: Promise<void> | null = null;
  // Compression usage-receipt attachment extracted to chatCore/compressionUsageReceipt.ts;
  // pass the in-flight analytics write + request id so behaviour stays byte-identical.
  const attachCompressionUsageReceiptAfterAnalytics = (
    usage: Record<string, unknown>,
    source: "provider" | "estimated" | "stream"
  ) =>
    attachCompressionUsageReceiptAfterAnalyticsFor(usage, source, {
      pendingWrite: compressionAnalyticsWritePromise,
      skillRequestId,
    });
  // Raw header value, kept separate from `pipelineSessionId`'s skillRequestId fallback
  // below so call_logs.session_tag is only ever set when the caller explicitly supplied the
  // header — never synthesized from the internal per-request skillRequestId.
  const explicitSessionIdHeader =
    (clientRawRequest?.headers && typeof clientRawRequest.headers.get === "function"
      ? clientRawRequest.headers.get("x-trouteai-session-id")
      : getHeaderValueCaseInsensitive(
          clientRawRequest?.headers ?? null,
          "x-trouteai-session-id"
        )) || null;
  const pipelineSessionId = explicitSessionIdHeader || skillRequestId;
  // Owner of this request's reasoning-replay entries: the API key, plus the session when the
  // client names one. Clients reuse tool-call ids such as `call_0`, so a write and a read must use
  // the same scope, and another key or session never gets this request's reasoning.
  const reasoningCacheScope = buildReasoningCacheScope(apiKeyInfo?.id, explicitSessionIdHeader);
  // The OpenAI-shaped transcript the replay pass saw, reported by translateRequest. A Responses
  // body carries `input`, not `messages`, so the write side needs this history to produce the key
  // the next request's read side computes for an assistant turn without a tool call.
  let reasoningReplayHistory: unknown[] | null = null;
  // Spread into the translateRequest options rather than written there, so a translator that
  // does not read these options yet simply ignores them. The Claude Code bridge's normalization
  // pass takes only the scope: its transcript is not what the target receives.
  const reasoningScopeOption = { reasoningCacheScope };
  const reasoningReplayOptions = {
    ...reasoningScopeOption,
    onReasoningReplayHistory: (messages: unknown[]) => {
      reasoningReplayHistory = Array.isArray(messages) ? messages : null;
    },
  };
  // persistAttemptLogs extracted to chatCore/attemptLogging.ts; bind the per-request context
  // once so the 16 call sites keep passing only the per-attempt args (byte-identical).
  const persistAttemptLogs = (args: PersistAttemptLogsArgs) =>
    persistAttemptLogsFor(args, {
      traceId,
      provider,
      connectionId,
      model,
      skillRequestId,
      detailedLoggingEnabled,
      reqLogger,
      pendingRequestId,
      clientRawRequest,
      requestedModel: clientModel,
      credentials,
      startTime,
      body,
      sourceFormat,
      targetFormat,
      comboName,
      comboStepId,
      comboExecutionKey,
      tokensCompressed,
      apiKeyInfo,
      noLogEnabled,
      correlationId,
      modelPinned,
      sessionTag: explicitSessionIdHeader,
      answerFallback: currentAnswerFallback,
    });

  // Primary path: merge client model id + alias target so config on either key applies; resolved
  // id wins on same header name. T5 family fallback uses only (nextModel, resolveModelAlias(next))
  // so A-model headers are not sent to B — see buildUpstreamHeadersForExecute.
  const connectionCustomUserAgent =
    credentials?.providerSpecificData &&
    typeof credentials.providerSpecificData === "object" &&
    typeof credentials.providerSpecificData.customUserAgent === "string"
      ? credentials.providerSpecificData.customUserAgent.trim()
      : "";

  // Upstream extra-header building extracted to chatCore/upstreamExecuteHeaders.ts; bind the
  // per-request inputs once and delegate so the existing call sites stay byte-identical.
  const buildUpstreamHeadersForExecute = (modelToCall: string): Record<string, string> =>
    buildUpstreamHeadersForExecuteFor({
      modelToCall,
      effectiveModel,
      provider,
      model,
      resolvedModel,
      sourceFormat,
      connectionCustomUserAgent,
      settings,
    });

  const streamUserAgent = [
    typeof userAgent === "string" ? userAgent : "",
    getHeaderValueCaseInsensitive(clientRawRequest?.headers ?? null, "user-agent") || "",
  ]
    .filter(Boolean)
    .join(" ");

  // Explicit per-request opt-in/out for the `</think>` close marker:
  // `x-trouteai-thinking-marker: off` suppresses it for
  // reasoning_content-native clients (e.g. Cursor's OpenAI path) that the UA
  // allowlist does not cover; absent the header, the UA policy applies.
  const thinkingMarkerHeader = getHeaderValueCaseInsensitive(
    clientRawRequest?.headers ?? null,
    THINKING_MARKER_HEADER
  );

  const explicitStreamAlias = resolveExplicitStreamAlias(body);

  // Remove non-standard non-stream aliases before provider translation/execution.
  // They are accepted for compatibility at the TRouteAI API boundary only.
  if (body && typeof body === "object") {
    const b = body as Record<string, unknown>;
    if (explicitStreamAlias !== undefined) {
      b.stream = explicitStreamAlias;
    }

    delete b.non_stream;
    delete b.disable_stream;
    delete b.disable_streaming;
    delete b.streaming;
  }

  // Codex /responses/compact is JSON-only whatever the body says. Everywhere else the
  // body's `stream` field alone decides (see resolveStreamFlag). Stream-only providers
  // (forceStream) still get a streamed upstream request (`upstreamStream` below); a JSON
  // client is answered by draining that stream into one JSON body.
  const providerRequiresStreaming = REGISTRY[provider]?.forceStream === true;
  const stream =
    nativeCodexPassthrough && isCompactResponsesEndpoint(endpointPath)
      ? false
      : resolveStreamFlag(body?.stream);

  // `settings` is already consolidated once near the top of handleChatCore
  // (the "fetch once, reuse" const). A second `const settings` here was a
  // duplicate same-scope declaration that broke the esbuild/tsx transform
  // ("settings has already been declared") and the production build. Reuse it.
  credentials = applyCodexGlobalFastServiceTier(provider, credentials, settings, {
    model: requestedModel,
    body: body && typeof body === "object" ? (body as Record<string, unknown>) : null,
  });
  effectiveServiceTier = resolveEffectiveServiceTier(body);
  setGeminiThoughtSignatureMode(settings.antigravitySignatureCacheMode);
  const semanticCacheEnabled = settings.semanticCacheEnabled !== false;

  const reqLogger = await createRequestLogger(sourceFormat, targetFormat, model, {
    enabled: detailedLoggingEnabled,
    captureStreamChunks: capturePipelineStreamChunks,
    maxStreamChunkBytes: getCallLogPipelineMaxSizeBytes(),
    requestId: pendingRequestId,
    model,
    provider: provider || undefined,
    connectionId: connectionId || credentials?.connectionId || undefined,
  });
  const pendingScope = { id: pendingRequestId, model, provider, connectionId: pendingConnId };
  const providerRequestCapture = createPreparedRequestLogger(reqLogger, pendingScope);
  // 0. Log client raw request (before format conversion)
  if (clientRawRequest) {
    reqLogger.logClientRawRequest(
      clientRawRequest.endpoint,
      clientRawRequest.body,
      clientRawRequest.headers
    );
  }
  const reasoningRouteDecision =
    body && typeof body === "object"
      ? (body as Record<string, unknown>)._trouteaiReasoningRouteTrace
      : null;
  if (reasoningRouteDecision) {
    reqLogger.logRouteDecision(reasoningRouteDecision);
    body = { ...(body as Record<string, unknown>) };
    delete (body as Record<string, unknown>)._trouteaiReasoningRouteTrace;
  }

  log?.debug?.("FORMAT", `${sourceFormat} → ${targetFormat} | stream=${stream}`);

  // ── Phase 9.1: Semantic cache check (temp=0, any streaming mode) ──
  // Taken once here: later steps rewrite token fields and tools, and the store must use the
  // same key as this read.
  const semanticCacheParamsKey =
    semanticCacheEnabled && (body as { temperature?: unknown })?.temperature === 0
      ? semanticCacheParams(body)
      : undefined;
  const cacheHit = await checkSemanticCache({
    semanticCacheEnabled,
    body,
    cacheParams: semanticCacheParamsKey,
    clientRawRequest,
    model,
    provider,
    stream: !!stream,
    reqLogger,
    effectiveServiceTier,
    connectionId,
    startTime,
    log,
    persistAttemptLogs,
    apiKeyId: apiKeyInfo?.id ?? undefined,
    echoModel,
    requestedModel: typeof clientModel === "string" ? clientModel : null,
    // Resolved once from the client's request; the body may be rewritten after this point.
    clientResponseFormat,
    // A hit closes exactly this request's pending entry.
    pendingScope,
  });
  if (cacheHit) {
    return cacheHit;
  }

  body = sanitizeChatRequestBody(body, sourceFormat, targetFormat);
  // Key id passed to builtin tool handlers (web search cost tracking). The
  // `x-trouteai-no-memory` header keeps its old effect: the handlers see "local".
  const rawToolOwnerId = (apiKeyInfo as Record<string, unknown> | null)?.id;
  const toolOwnerId =
    !isNoMemoryRequested(clientRawRequest?.headers ?? null) &&
    typeof rawToolOwnerId === "string" &&
    rawToolOwnerId.trim().length > 0
      ? rawToolOwnerId
      : null;

  // Translate request (pass reqLogger for intermediate logging)
  // ── Proactive Context Compression (Phase 4) ──
  // Only when the operator turned prompt compression on (Settings → Compression, off by
  // default): shortening a conversation silently (tool results cut to 2,000 characters,
  // older images and thinking dropped) breaks the client's prompt cache and hides the real
  // size from agents such as Claude Code, which then never compact on their own and end up
  // over the window. With it off the body is sent as the client built it, and a request
  // that is too big gets an error the client recovers from (utils/contextOverflowError.ts).
  const compressionBody = body
    ? adaptBodyForCompression(body as Record<string, unknown>).body
    : null;
  const allMessages = compressionBody?.messages || body?.contents || body?.request?.contents || [];
  let cavemanOutputModeApplied = false;
  let cavemanOutputModeIntensity: string | null = null;
  let preCompressionBody: typeof body | null = null;
  let compressionResponseMeta: string | null = null;
  // Delegated Context Editing (Claude only): captured at the canonical compression
  // settings read below, then threaded to executor.execute() further down. Lives at
  // function scope because the read happens inside the per-message compression block.
  let contextEditingEnabled = false;
  // Proactive and last-resort context trimming (compressContext) — see the note above.
  let contextTrimAllowed = false;
  // Hoisted to function scope (not just the compression-block scope below) so the
  // combo-resolved override survives to the final enforceOutputTokenBudget() call
  // further down (the context limit resolved by the combo was silently
  // discarded because it only existed inside this `if` block).
  let contextLimit = getTokenLimit(provider, effectiveModel);
  if (body && Array.isArray(allMessages) && allMessages.length > 0) {
    let estimatedTokens = estimateTokens(allMessages);
    const compressionSettingsResult = await resolveCompressionSettings(log);
    const compressionSettings: CompressionConfig | null = compressionSettingsResult.settings;
    // Operator-named model/endpoint exclusions bypass the whole pipeline, exactly
    // like compression being globally disabled, so the body is provably byte-identical.
    const compressionExcluded = isCompressionExcluded(
      { provider, model: effectiveModel },
      compressionSettings?.exclusions
    );
    let promptCompressionEnabled = compressionSettingsResult.enabled && !compressionExcluded;
    // Claude Code (and its helpers and SDK runs) keeps what it sent up to the model's window: it
    // compacts by itself when told "prompt is too long", and a silent cut (tool results to 2,000
    // characters, old turns dropped) would lose earlier work and make the step cold at the
    // upstream. Every other client, Messages route included, is trimmed as before when the
    // operator's compression switch is on; a client that cannot be recognised is trimmed too.
    contextTrimAllowed =
      promptCompressionEnabled &&
      !(sourceFormat === FORMATS.CLAUDE && isClaudeCodeClient(streamUserAgent));
    contextEditingEnabled = compressionSettingsResult.contextEditingEnabled;
    if (compressionExcluded) {
      void writeCompressionSkip(
        {
          stats: {
            originalTokens: estimatedTokens,
            compressedTokens: estimatedTokens,
            savingsPercent: 0,
            techniquesUsed: [],
            mode: "off",
            timestamp: Date.now(),
          },
          provider,
          effectiveModel,
          effectiveServiceTier,
          comboName,
          mode: "off",
          compressionComboId: null,
          skillRequestId,
          cavemanOutputModeApplied: false,
          cavemanOutputModeIntensity: null,
          log,
        },
        "excluded"
      );
    }

    // --- Modular Compression Pipeline (Phase 1 Lite + Phase 2 Standard/Caveman + Phase 3 Aggressive) ---
    // Runs BEFORE the existing reactive compressContext() to proactively reduce tokens.
    try {
      const {
        selectCompressionStrategy,
        selectCompressionPlan,
        enginesMapDerivesStackedPipeline,
        activeComboResolves,
        applyCompressionAsync,
        resolveCacheAwareConfig,
        formatCompressionMeta,
        buildNamedComboLookup,
        formatCompressionAnnotation,
      } = await import("../services/compression/strategySelector.ts");
      const { trackCompressionStats } = await import("../services/compression/stats.ts");
      let config: CompressionConfig = compressionSettings ?? {
        enabled: false,
        defaultMode: "off",
        autoTriggerTokens: 0,
        cacheMinutes: 5,
        preserveSystemPrompt: true,
        comboOverrides: {},
      };
      if (compressionExcluded) config = { ...config, enabled: false };
      if (!promptCompressionEnabled || !compressionSettings) {
        log?.debug?.("COMPRESSION", "Prompt compression disabled or unavailable");
      }
      let compressionComboKey = comboName ?? null;
      let compressionComboApplied = false;
      const applyCompressionComboConfig = (
        compressionCombo: RuntimeCompressionCombo | null,
        routingOverrideIds: string[] = []
      ): boolean => {
        if (!compressionCombo || compressionCombo.pipeline.length === 0) return false;
        const comboLanguagePacks = [
          ...new Set(
            compressionCombo.languagePacks
              .map((pack) => pack.trim())
              .filter((pack) => pack.length > 0)
          ),
        ];
        const comboOutputIntensity = (
          ["lite", "full", "ultra"].includes(compressionCombo.outputModeIntensity)
            ? compressionCombo.outputModeIntensity
            : (config.cavemanOutputMode?.intensity ?? "full")
        ) as "lite" | "full" | "ultra";
        const comboDefaultLanguage =
          comboLanguagePacks.find((pack) => pack === config.languageConfig?.defaultLanguage) ??
          comboLanguagePacks[0] ??
          config.languageConfig?.defaultLanguage ??
          "en";
        const comboOverrides = { ...(config.comboOverrides ?? {}) };
        for (const id of routingOverrideIds) {
          if (id) comboOverrides[id] = "stacked";
        }
        config = {
          ...config,
          compressionComboId: compressionCombo.id,
          stackedPipeline: compressionCombo.pipeline,
          languageConfig: {
            ...(config.languageConfig ?? {
              enabled: false,
              defaultLanguage: "en",
              autoDetect: true,
              enabledPacks: ["en"],
            }),
            enabled: true,
            defaultLanguage: comboDefaultLanguage,
            enabledPacks:
              comboLanguagePacks.length > 0
                ? comboLanguagePacks
                : (config.languageConfig?.enabledPacks ?? ["en"]),
          },
          cavemanOutputMode: {
            ...(config.cavemanOutputMode ?? {
              enabled: false,
              intensity: "full",
              autoClarity: true,
            }),
            enabled: compressionCombo.outputMode,
            intensity: comboOutputIntensity,
          },
          comboOverrides,
        };
        compressionComboApplied = true;
        return true;
      };
      if ((isCombo && comboName) || routingComboId) {
        try {
          const { getComboByName } = await import("../../src/lib/localDb");
          let comboConfig = await getComboByName(comboName);
          if (!comboConfig && comboName?.startsWith("combo/")) {
            comboConfig = await getComboByName(comboName.substring(6));
          }
          const comboRuntimeConfig =
            comboConfig?.config && typeof comboConfig.config === "object"
              ? (comboConfig.config as Record<string, unknown>)
              : {};
          const comboMode =
            typeof comboRuntimeConfig.compressionMode === "string"
              ? comboRuntimeConfig.compressionMode
              : typeof comboConfig?.compressionOverride === "string"
                ? comboConfig.compressionOverride
                : null;
          if (
            comboMode === "off" ||
            comboMode === "lite" ||
            comboMode === "standard" ||
            comboMode === "aggressive" ||
            comboMode === "ultra" ||
            comboMode === "rtk" ||
            comboMode === "stacked"
          ) {
            config = {
              ...config,
              comboOverrides: {
                ...(config.comboOverrides ?? {}),
                ...(comboName ? { [comboName]: comboMode } : {}),
                ...(comboConfig?.id ? { [String(comboConfig.id)]: comboMode } : {}),
              },
            };
            compressionComboKey = comboName;
          }
          const routingComboIds = [
            comboConfig?.id,
            comboName,
            routingComboId,
            comboName?.startsWith("combo/") ? comboName.substring(6) : null,
          ].filter((id): id is string => typeof id === "string" && id.length > 0);
          if (routingComboIds.length > 0) {
            const { getCompressionComboForRoutingCombo } =
              await import("../../src/lib/db/compressionCombos.ts");
            const assignedCompressionCombo =
              routingComboIds
                .map((id) => getCompressionComboForRoutingCombo(id))
                .find((combo) => combo !== null) ?? null;
            if (
              applyCompressionComboConfig(
                assignedCompressionCombo as RuntimeCompressionCombo | null,
                routingComboIds
              )
            ) {
              compressionComboKey = comboName;
            }
          }
        } catch (err) {
          log?.debug?.(
            "COMPRESSION",
            "Combo compression override lookup skipped: " +
              (err instanceof Error ? err.message : String(err))
          );
        }
      }
      let namedCombos: Record<string, CompressionPipelineStep[]> = {};
      try {
        const { listCompressionCombos } = await import("../../src/lib/db/compressionCombos.ts");
        namedCombos = buildNamedComboLookup(listCompressionCombos());
      } catch (err) {
        log?.debug?.(
          "COMPRESSION",
          "Named combos load skipped: " + (err instanceof Error ? err.message : String(err))
        );
      }
      // Phase 3: per-request override. Unknown values fall through in the resolver (never error).
      const compressionHeader = resolveCompressionHeader(clientRawRequest?.headers ?? null);
      if (compressionHeader) {
        log?.debug?.("COMPRESSION", `x-trouteai-compression header: ${compressionHeader}`);
      }
      const connectionCacheOverride = resolveConnectionCacheOverride(
        credentials?.providerSpecificData
      );
      const modeBeforeOutputTransform = selectCompressionStrategy(
        config,
        compressionComboKey,
        estimatedTokens,
        body as Record<string, unknown>,
        { provider, targetFormat, model: effectiveModel, connectionCacheOverride },
        namedCombos,
        compressionHeader
      );
      if (
        modeBeforeOutputTransform === "stacked" &&
        !compressionComboApplied &&
        !config.compressionComboId &&
        isBuiltinStackedPipeline(config.stackedPipeline) &&
        // Don't let the legacy default combo override a panel-configured engines map: when the
        // operator's explicit engines derive their own stacked pipeline, that pipeline (applied
        // below from compressionPlan.stackedPipeline) is authoritative. Legacy/backfilled
        // installs (enginesExplicit false) still fall through to the seeded default combo.
        !enginesMapDerivesStackedPipeline(config) &&
        // Never let the legacy seeded default combo shadow the operator's active profile.
        !activeComboResolves(config, namedCombos)
      ) {
        try {
          const { getDefaultCompressionCombo } =
            await import("../../src/lib/db/compressionCombos.ts");
          const defaultCompressionCombo = getDefaultCompressionCombo();
          if (
            isStackedCompressionCombo(defaultCompressionCombo as RuntimeCompressionCombo | null) &&
            applyCompressionComboConfig(defaultCompressionCombo as RuntimeCompressionCombo | null)
          ) {
            log?.debug?.(
              "COMPRESSION",
              `Default compression combo applied: ${defaultCompressionCombo?.id}`
            );
          }
        } catch (err) {
          log?.debug?.(
            "COMPRESSION",
            "Default compression combo lookup skipped: " +
              (err instanceof Error ? err.message : String(err))
          );
        }
      }
      // Phase 4A: unified output styles (supersedes cavemanOutputMode via the back-compat shim).
      let outputStyleResult:
        import("../services/compression/outputStyles/apply.ts").OutputStylesResult | null = null;
      if (config.enabled && compressionHeader?.trim().toLowerCase() !== "off") {
        try {
          const { resolveOutputStyleSelection } =
            await import("../services/compression/outputStyles/backCompat.ts");
          const selection = resolveOutputStyleSelection(config);
          if (selection.length > 0) {
            const { applyOutputStyles } =
              await import("../services/compression/outputStyles/apply.ts");
            const outputStyleLanguage =
              config.languageConfig?.enabled === true
                ? config.languageConfig.defaultLanguage
                : "en";
            outputStyleResult = applyOutputStyles(
              body as Parameters<typeof applyOutputStyles>[0],
              selection,
              outputStyleLanguage
            );
            if (outputStyleResult.applied) {
              body = outputStyleResult.body as typeof body;
              cavemanOutputModeApplied = true;
              cavemanOutputModeIntensity =
                outputStyleResult.appliedStyles?.map((s) => `${s.id}:${s.level}`).join(",") ?? null;
              estimatedTokens = estimateTokens(body?.messages ?? body?.input ?? []);
              log?.debug?.("COMPRESSION", "Output styles applied");
            } else if (
              outputStyleResult.skippedReason &&
              outputStyleResult.skippedReason !== "no_styles"
            ) {
              log?.debug?.(
                "COMPRESSION",
                `Output styles skipped: ${outputStyleResult.skippedReason}`
              );
            }
          }
        } catch (err) {
          log?.debug?.(
            "COMPRESSION",
            "Output styles skipped: " + (err instanceof Error ? err.message : String(err))
          );
        }
      }
      const compressionInputBody = body as Record<string, unknown>;
      // Adaptive context-budget: model context window + request max_tokens drive
      // the budget target. getTokenLimit is already imported; provider/effectiveModel resolved above.
      const adaptiveModelContextLimit =
        provider && effectiveModel ? getTokenLimit(provider, effectiveModel) : null;
      const requestMaxTokens =
        typeof (compressionInputBody as Record<string, unknown>)?.max_tokens === "number"
          ? ((compressionInputBody as Record<string, unknown>).max_tokens as number)
          : null;
      let adaptiveTelemetry:
        import("../services/compression/adaptiveCompression/types.ts").AdaptiveTelemetry | null =
        null;
      const compressionPlan = selectCompressionPlan(
        config,
        compressionComboKey,
        estimatedTokens,
        compressionInputBody,
        { provider, targetFormat, model: effectiveModel, connectionCacheOverride },
        namedCombos,
        compressionHeader,
        {
          modelContextLimit: adaptiveModelContextLimit,
          requestMaxTokens: requestMaxTokens,
          onAdaptive: (t) => {
            adaptiveTelemetry = t;
          },
        }
      );
      const mode = compressionPlan.mode as CompressionConfig["defaultMode"];
      if (adaptiveTelemetry && adaptiveTelemetry.fit === false) {
        log?.warn?.(
          "COMPRESSION",
          `adaptive budget-exceeded: target=${adaptiveTelemetry.target} headroomAfter=${adaptiveTelemetry.headroomAfter} stages=${adaptiveTelemetry.stagesApplied.join(",")} (best-effort plan sent, content preserved)`
        );
      }
      compressionResponseMeta = formatCompressionMeta(compressionPlan);
      // When the per-engine toggle map derives a stacked pipeline (and no named/routing
      // combo already set config.stackedPipeline), feed that derived pipeline through so
      // applyCompressionAsync (which reads config.stackedPipeline for stacked mode) runs the
      // engines the operator actually toggled on instead of the built-in rtk+caveman default.
      if (
        mode === "stacked" &&
        compressionPlan.stackedPipeline.length > 0 &&
        !compressionComboApplied &&
        !config.compressionComboId
      ) {
        config = {
          ...config,
          stackedPipeline: compressionPlan.stackedPipeline as CompressionConfig["stackedPipeline"],
        };
      }
      let compressionAnalyticsRecorded = false;
      if (mode !== "off") {
        // In a caching context, never compress the system prompt (cacheable prefix)
        // even if the operator disabled preserveSystemPrompt — honors the cache-aware flag
        // that selectCompressionStrategy can only partially apply via the mode string.
        const cacheCtx = { provider, targetFormat, model: effectiveModel, connectionCacheOverride };
        const compressionConfig = resolveCacheAwareConfig(config, compressionInputBody, cacheCtx);
        const compressionPrincipalId = apiKeyInfo?.id ? String(apiKeyInfo.id) : undefined;
        const compressionOptions = {
          model: effectiveModel,
          // Feed the AUTHORITATIVE capability (model spec / models.dev sync / DB
          // override, with the conservative model-id fragment heuristic only as its
          // last-resort fallback) instead of calling the heuristic directly here. The
          // heuristic alone wrongly returned false for e.g. gpt-5.5 (registered
          // supportsVision:true in modelSpecs but absent from the deliberately-conservative
          // fragment list), and lite.ts's gate (`supportsVision !== false`) treated that
          // false as "strip every image_url block". Resolves to `null` for genuinely unknown
          // models, which is intentionally NOT `false` so the gate still preserves images.
          supportsVision: getResolvedModelCapabilities({ provider, model: effectiveModel })
            .supportsVision,
          // Official direct routes ('anthropic' API key and 'claude' OAuth) vs aggregators:
          // the omniglyph engine requires 'direct' — aggregators resize images
          // (measured 2026-07-06). OAuth 'claude' is an official direct route.
          providerTransport:
            provider === "anthropic" || provider === "claude"
              ? ("direct" as const)
              : ("aggregator" as const),
          config: compressionConfig,
          cachingContext: cacheCtx,
          principalId: compressionPrincipalId,
          // Stream per-engine progress live (best-effort) before compression.completed.
          onEngineStep: (s) => {
            try {
              const stepPayload = {
                requestId: traceId,
                comboId: null,
                mode,
                stepIndex: s.stepIndex,
                totalSteps: s.totalSteps,
                engine: s.engine,
                state: s.state,
                originalTokens: s.originalTokens,
                compressedTokens: s.compressedTokens,
                savingsPercent: s.savingsPercent,
                ...(s.durationMs !== undefined ? { durationMs: s.durationMs } : {}),
                timestamp: Date.now(),
              };
              emit("compression.step", stepPayload);
              void forwardDashboardEventToLiveWs("compression.step", stepPayload);
            } catch (_stepErr) {
              // best-effort live event — never fail the request
            }
          },
        };
        const runCompression = (input: Record<string, unknown>) =>
          applyCompressionAsync(input, mode, compressionOptions);
        let result: CompressionResult;
        if (compressionConfig.liveZone?.enabled === true) {
          const { applyLiveZoneCompression } = await import("../services/compression/liveZone.ts");
          const explicitSessionId =
            clientRawRequest?.headers && typeof clientRawRequest.headers.get === "function"
              ? clientRawRequest.headers.get("x-trouteai-session-id")
              : getHeaderValueCaseInsensitive(
                  clientRawRequest?.headers ?? null,
                  "x-trouteai-session-id"
                );
          const liveZoneSessionId =
            explicitSessionId ||
            generateSessionId(compressionInputBody, {
              provider,
              connectionId: getCurrentConnectionId() ?? undefined,
            }) ||
            undefined;
          result = await applyLiveZoneCompression(
            compressionInputBody,
            {
              principalId: compressionPrincipalId,
              sessionId: liveZoneSessionId,
              variant: {
                mode,
                provider,
                model: effectiveModel,
                config: compressionConfig,
                cachePrefix: {
                  system: compressionInputBody.system,
                  systemInstruction: compressionInputBody.systemInstruction,
                  system_instruction: compressionInputBody.system_instruction,
                  instructions: compressionInputBody.instructions,
                  tools: compressionInputBody.tools,
                  toolChoice: compressionInputBody.tool_choice,
                },
              },
              ttlMinutes: compressionConfig.cacheMinutes,
            },
            runCompression
          );
        } else {
          result = await runCompression(compressionInputBody);
        }
        if (result.stats) {
          const annotation = formatCompressionAnnotation(result.stats);
          if (annotation) {
            compressionResponseMeta = `${compressionResponseMeta}; ${annotation}`;
          }
          if (result.compressed) {
            body = result.body as typeof body;
            estimatedTokens = result.stats.compressedTokens;
            tokensCompressed = Math.max(
              0,
              result.stats.originalTokens - result.stats.compressedTokens
            );
          }

          // Fire-and-forget: emit live compression event for dashboard (U5).
          // Guard: only emit when compression actually ran and produced stats.
          if (result.compressed && result.stats) {
            try {
              const compressionCompletedPayload = {
                requestId: traceId,
                comboId: result.stats.compressionComboId ?? null,
                mode,
                originalTokens: result.stats.originalTokens,
                compressedTokens: result.stats.compressedTokens,
                savingsPercent: result.stats.savingsPercent,
                // Single-engine modes leave engineBreakdown empty; synthesize a 1-entry
                // breakdown so the studio shows a real engine node instead of an empty pipeline.
                engineBreakdown: ensureEngineBreakdown(result.stats),
                validationWarnings: result.stats.validationWarnings,
                fallbackApplied: result.stats.fallbackApplied,
                ...(adaptiveTelemetry ? { adaptive: adaptiveTelemetry } : {}),
                timestamp: Date.now(),
              };
              emit("compression.completed", compressionCompletedPayload);
              void forwardDashboardEventToLiveWs(
                "compression.completed",
                compressionCompletedPayload
              );
            } catch (_emitErr) {
              // never propagate into the hot path — but log like the sibling
              // fire-and-forget blocks so a throwing event bus isn't fully silent.
              log?.debug?.(
                "COMPRESSION",
                "compression.completed emit skipped: " +
                  (_emitErr instanceof Error ? _emitErr.message : String(_emitErr))
              );
            }
          }

          if (result.compressed || result.stats.fallbackApplied || cavemanOutputModeApplied) {
            trackCompressionStats(result.stats);
            compressionAnalyticsRecorded = true;
            compressionAnalyticsWritePromise = writeCompressionAnalytics({
              stats: result.stats,
              provider,
              effectiveModel,
              effectiveServiceTier,
              comboName,
              mode,
              compressionComboId: config.compressionComboId,
              skillRequestId,
              cavemanOutputModeApplied,
              cavemanOutputModeIntensity,
              log,
            });
            await compressionAnalyticsWritePromise;
          } else {
            // Compression was attempted (mode active, engines ran) but produced no
            // recordable saving — e.g. a Stacked RTK→Caveman pipeline on already-compact
            // context. Record a skip row so analytics can distinguish "ran but saved
            // nothing" from "never ran" instead of dropping it silently.
            compressionAnalyticsRecorded = true;
            compressionAnalyticsWritePromise = writeCompressionSkip(
              {
                stats: result.stats,
                provider,
                effectiveModel,
                effectiveServiceTier,
                comboName,
                mode,
                compressionComboId: config.compressionComboId,
                skillRequestId,
                cavemanOutputModeApplied,
                cavemanOutputModeIntensity,
                log,
              },
              "no_savings"
            );
            await compressionAnalyticsWritePromise;
          }

          if (result.compressed) {
            recordCompressionCacheStats({
              compressionInputBody,
              provider,
              targetFormat,
              effectiveModel,
              mode,
              stats: result.stats,
              connectionCacheOverride,
              log,
            });
            log?.info?.(
              "COMPRESSION",
              `Prompt compressed (${mode}): ${result.stats.originalTokens} -> ${result.stats.compressedTokens} tokens (${result.stats.savingsPercent}% saved, techniques: ${result.stats.techniquesUsed.join(",")})`
            );
          }
        }
      }
      if (cavemanOutputModeApplied && !compressionAnalyticsRecorded) {
        compressionAnalyticsWritePromise = writeCavemanOutputAnalytics({
          comboName,
          provider,
          compressionComboId: config.compressionComboId,
          estimatedTokens,
          skillRequestId,
          cavemanOutputModeIntensity,
          log,
        });
        await compressionAnalyticsWritePromise;
      }
      emitOutputStyleTelemetry({
        outputStyleResult,
        skillRequestId,
        traceId,
        effectiveModel,
        provider,
        compressionComboId: config.compressionComboId,
        estimatedTokens,
        log,
      });
    } catch (err) {
      log?.warn?.(
        "COMPRESSION",
        "Compression pipeline error (non-fatal): " +
          (err instanceof Error ? err.message : String(err))
      );
    }
    // --- End Modular Compression Pipeline ---

    if (!promptCompressionEnabled) {
      log?.debug?.(
        "CONTEXT",
        "Prompt Compression engines disabled; reactive context compaction still applies when over threshold"
      );
    }
    // Only compression needs the combo-wide limits; enforcement below uses this target's own
    // known limit, so skip the combo lookup (and its per-target DB reads) when trimming is off.
    if (contextTrimAllowed && isCombo && comboName) {
      log?.debug?.("CONTEXT", `Attempting to resolve combo limits for comboName=${comboName}`);
      try {
        const { getComboByName } = await import("../../src/lib/localDb");
        const { resolveComboTargets } = await import("../services/combo.ts");
        let comboConfig = await getComboByName(comboName);
        if (!comboConfig && comboName.startsWith("combo/")) {
          comboConfig = await getComboByName(comboName.substring(6));
        }
        let comboTargetLimits: number[] = [];
        if (comboConfig) {
          const allCombosData = await getCombosCached();
          const targets = resolveComboTargets(
            comboConfig as unknown as { name: string; models: unknown[] },
            allCombosData as unknown as { name: string; models: unknown[] }[]
          );
          comboTargetLimits = targets.map((t: { modelStr?: string; provider?: string }) =>
            // Fall back to ResolvedComboTarget.provider when modelStr lacks a
            // provider/ prefix — parseModel alone returns provider:null.
            getComboTargetTokenLimit({
              modelStr: t.modelStr,
              provider: t.provider,
            })
          );
        }
        // chatCore executes per concrete target (handleSingleModel resolves
        // provider/effectiveModel before delegating). Compress against THIS
        // target's window; min(...allTargets) is only a defensive fallback —
        // the old unconditional min compressed a 1M-target request at the
        // smallest sibling's window ("agent keeps forgetting things").
        const resolved = resolveComboContextLimit({
          provider,
          model: effectiveModel,
          comboTargetLimits,
        });
        contextLimit = resolved.limit;
        log?.debug?.(
          "CONTEXT",
          `Combo context limit: ${resolved.limit} (source=${resolved.source})`
        );
      } catch (err) {
        log?.warn?.("CONTEXT", "Failed to resolve combo limits for compression: " + err);
      }
    }

    const COMPRESSION_THRESHOLD = 0.7;
    let reservedTokens = 0;
    if (Array.isArray(body.tools)) {
      reservedTokens = estimateTokens(body.tools);
    }
    const threshold = Math.max(
      1,
      Math.floor((Math.max(1, contextLimit) - reservedTokens) * COMPRESSION_THRESHOLD)
    );

    log?.debug?.(
      "CONTEXT",
      `Checking compression: ${estimatedTokens} tokens vs ${threshold} threshold (${contextLimit} limit, ${reservedTokens} reserved)`
    );

    // Capture pre-compression body so translators can access original message
    // content even after compression alters it (e.g. stable Kiro conversationId).
    preCompressionBody = body;

    // Reactive context compaction is independent of optional prompt-compression
    // engines (Caveman/RTK). Codex Desktop / Responses clients need this path even
    // when those engines are off, otherwise multi-turn image sessions hard-reject
    // at the budget check below.
    // The trigger uses the estimate of the size checks (no reasoning, no signatures): the raw
    // characters / 4 of the messages counted thinking and signatures, up to 4.7 times what the
    // upstream counts on real sessions, and so trimmed conversations far below the window.
    if (
      contextTrimAllowed &&
      estimatedTokens > threshold &&
      estimateRequestInputTokens({
        messages: body.messages,
        input: body.input,
        contents: body.contents,
      }) > threshold
    ) {
      log?.info?.(
        "CONTEXT",
        `Proactive compression triggered: ${estimatedTokens} tokens > ${threshold} threshold (${contextLimit} limit)`
      );

      // Adapt Responses `input[]` → messages so compressContext can run, then restore.
      const ctxAdapter = adaptBodyForCompression(body as Record<string, unknown>);
      const compressionResult = compressContext(ctxAdapter.body, {
        provider,
        model: effectiveModel,
        maxTokens: threshold,
        reserveTokens: 0,
      });

      if (compressionResult.compressed && compressionResult.body) {
        body = ctxAdapter.adapted
          ? ctxAdapter.restore(compressionResult.body as Record<string, unknown>, {
              dropMissingMappedItems: true,
            })
          : compressionResult.body;
        const stats = compressionResult.stats;
        tokensCompressed = Math.max(0, (stats?.original ?? 0) - (stats?.final ?? 0));
        const layersInfo =
          stats && "layers" in stats && Array.isArray(stats.layers)
            ? ` (layers: ${stats.layers.map((l: { name: string }) => l.name).join(", ")})`
            : "";

        log?.info?.(
          "CONTEXT",
          `Context compressed: ${stats.original} → ${stats.final} tokens${layersInfo}`
        );

        logAuditEvent({
          action: "context.proactive_compression",
          actor: apiKeyInfo?.name || "system",
          target: connectionId || provider || "chat",
          details: {
            provider,
            model: effectiveModel,
            original_tokens: stats.original,
            final_tokens: stats.final,
            layers: "layers" in stats ? stats.layers : undefined,
          },
        });
      } else {
        log?.debug?.("CONTEXT", `Compression not applied: context already fits within target`);
      }
    }
  } else {
    log?.debug?.(
      "CONTEXT",
      `Skipping compression check: body=${!!body}, hasMessages=${Array.isArray(allMessages)}`
    );
  }

  // Re-check the concrete target after all compression passes. Combo compatibility
  // filtering is advisory and may preserve an all-incompatible pool; this is the
  // hard boundary that prevents a too-large prompt (or a negative token budget)
  // from reaching an OpenAI-compatible upstream such as NVIDIA NIM.
  // The same estimate the combo gate and the auto strategy use (earlier-turn reasoning,
  // which providers do not count, left out).
  let finalEstimatedInputTokens = estimateRequestInputTokens(body);
  // Reuse the already-resolved `contextLimit` (may have been narrowed to the
  // per-target combo window above, resolveComboContextLimit) instead of a bare
  // getTokenLimit(provider, effectiveModel) re-fetch, which would silently
  // discard that combo-aware override and re-widen the last-resort budget.
  const finalContextLimit = contextLimit;
  const toolsReserve = Array.isArray(body?.tools) ? estimateTokens(body.tools) : 0;

  // Last-resort compaction against the concrete input budget (not the 70% threshold).
  // Covers cases where the proactive pass was skipped or still left the request oversized.
  if (contextTrimAllowed && finalEstimatedInputTokens >= finalContextLimit && body) {
    const lastResortTarget = Math.max(1, finalContextLimit - toolsReserve - 1);
    const lastResortAdapter = adaptBodyForCompression(body as Record<string, unknown>);
    const lastResortResult = compressContext(lastResortAdapter.body, {
      provider,
      model: effectiveModel,
      maxTokens: lastResortTarget,
      reserveTokens: 0,
    });
    if (lastResortResult.compressed && lastResortResult.body) {
      body = lastResortAdapter.adapted
        ? lastResortAdapter.restore(lastResortResult.body as Record<string, unknown>, {
            dropMissingMappedItems: true,
          })
        : lastResortResult.body;
      finalEstimatedInputTokens = estimateRequestInputTokens(body);
      log?.info?.(
        "CONTEXT",
        `Last-resort context compaction: ${lastResortResult.stats?.original} → ${lastResortResult.stats?.final} tokens ` +
          `(re-estimated input ${finalEstimatedInputTokens}, limit ${finalContextLimit})`
      );
    }
  }

  // Key the lookup by { provider, model } — the bare-string form resolves to
  // `provider: null`, which skips both the registry cap and the operator's
  // `max_token` capability override, the documented escape hatch for a
  // wrong synced `limit_output`. Clamping against a stale spec while the operator
  // raised the ceiling would silently truncate output.
  const modelOutputCap = toPositiveInteger(
    getExplicitModelOutputCap({ provider, model: effectiveModel })
  );
  // Only a limit that is really known for this model is enforced (not a provider default or
  // a name guess), and only a request whose input is clearly over it is refused here — the
  // estimate is characters / 4. Anything closer goes to the provider, whose answer is exact
  // (and whose overflow error is reworded for the client, utils/contextOverflowError.ts).
  const limitIsKnown = isModelSpecificTokenLimit(provider, effectiveModel);
  if (limitIsKnown && isClearlyOverContextLimit(finalEstimatedInputTokens, finalContextLimit)) {
    const message = promptTooLongMessage(finalEstimatedInputTokens, finalContextLimit);
    log?.warn?.("CONTEXT", `${provider}/${effectiveModel}: ${message} (estimated)`);
    trackPendingRequest(model, provider, connectionId, false);
    return createErrorResult(
      HTTP_STATUS.BAD_REQUEST,
      message,
      null,
      "context_length_exceeded",
      "invalid_request_error"
    );
  }
  // Output fields are clamped so input + output fits the known window by the estimate, but
  // never below MIN_OUTPUT_ROOM_TOKENS: an over-estimate must not cut a reply short, and a
  // provider that really has no room says so in words the client recovers from.
  const defaultOutputTokens =
    targetFormat === FORMATS.CLAUDE && sourceFormat !== FORMATS.CLAUDE ? DEFAULT_MAX_TOKENS : 0;
  const enforcedContextLimit = limitIsKnown ? finalContextLimit : Number.MAX_SAFE_INTEGER;
  const outputBudget = enforceOutputTokenBudget(
    body as Record<string, unknown>,
    Math.min(finalEstimatedInputTokens, Math.max(0, enforcedContextLimit - MIN_OUTPUT_ROOM_TOKENS)),
    enforcedContextLimit,
    defaultOutputTokens,
    modelOutputCap
  );
  if (!outputBudget.ok) {
    // Only without a body: the default output a Claude target needs does not fit.
    const message = inputPlusMaxTokensMessage(
      finalEstimatedInputTokens,
      defaultOutputTokens,
      finalContextLimit
    );
    log?.warn?.("CONTEXT", `${provider}/${effectiveModel}: ${message} (estimated)`);
    trackPendingRequest(model, provider, connectionId, false);
    return createErrorResult(
      HTTP_STATUS.BAD_REQUEST,
      message,
      null,
      "context_length_exceeded",
      "invalid_request_error"
    );
  }
  if (outputBudget.adjustedFields.length > 0) {
    // A field can also be adjusted by *removal* (invalid/non-positive value), which
    // the cap did not cause — so state the ceiling in effect rather than claiming
    // the cap drove this particular adjustment.
    const outputCeiling = Math.min(
      outputBudget.availableOutputTokens,
      modelOutputCap ?? Number.MAX_SAFE_INTEGER
    );
    log?.info?.(
      "CONTEXT",
      `Adjusted invalid or oversized output token fields (${outputBudget.adjustedFields.join(", ")}); ` +
        (outputCeiling < Number.MAX_SAFE_INTEGER
          ? `output ceiling in effect: ${outputCeiling} (${provider}/${effectiveModel})`
          : "invalid values removed")
    );
  }
  body = outputBudget.body;

  // Images: a model whose capability data says it cannot see is refused by name before anything
  // is sent (a combo already skips such targets); for Kiro, which takes inline bytes only, images
  // given by URL are downloaded here (public addresses only, size and count limits).
  if (requestHasImageInput(body)) {
    const imageModelLabel = provider ? `${provider}/${effectiveModel}` : String(effectiveModel);
    if (
      getResolvedModelCapabilities({ provider, model: effectiveModel }).supportsVision === false
    ) {
      trackPendingRequest(model, provider, connectionId, false);
      return createErrorResult(
        400,
        modelCannotSeeMessage(imageModelLabel),
        null,
        "model_not_vision_capable",
        "invalid_request_error"
      );
    }
    if (targetFormat === FORMATS.KIRO) {
      try {
        body = await inlineRemoteImages(body, clientRawRequest?.signal ?? null);
      } catch (error) {
        trackPendingRequest(model, provider, connectionId, false);
        const message =
          error instanceof ImageInputError ? error.message : "An image URL could not be fetched.";
        return createErrorResult(400, message, null, "invalid_image", "invalid_request_error");
      }
    }
  }

  let translatedBody = body;
  const isClaudePassthrough = sourceFormat === FORMATS.CLAUDE && targetFormat === FORMATS.CLAUDE;
  const isClaudeCodeCompatible = isClaudeCodeCompatibleProvider(provider);
  const isClaudeCodeSemanticPassthrough = isClaudeCodeSemanticPassthroughRequest({
    provider,
    sourceFormat,
    targetFormat,
    headers: clientRawRequest?.headers,
    userAgent,
  });
  // `forceStream` providers (e.g. Cline / ClinePass) only implement upstream
  // streaming — a non-streaming request returns "generateText is not implemented"
  // / an empty body. Force the upstream request to stream even when the client
  // wants JSON; the non-streaming branch below accumulates the SSE and converts
  // it back to JSON (same mechanism already used for Claude-Code-compatible
  // providers via isClaudeCodeCompatible).
  const upstreamStream = stream || isClaudeCodeCompatible || providerRequiresStreaming;
  let ccSessionId: string | null = null;
  const stripTypes = getStripTypesForProviderModel(provider || "", model || "");

  // A model whose registry entry lists content it cannot take (`strip`) is refused by name, as
  // the vision rule above does: dropping the content would answer a question the model was
  // never shown in full.
  if (Array.isArray(translatedBody?.messages) && stripTypes.length > 0) {
    const kinds = findUnsupportedContentKinds(translatedBody.messages, stripTypes);
    if (kinds.length > 0) {
      trackPendingRequest(model, provider, connectionId, false);
      return createErrorResult(
        400,
        unsupportedContentMessage(provider ? `${provider}/${model}` : String(model), kinds),
        null,
        "model_content_not_supported",
        "invalid_request_error"
      );
    }
  }

  // Determine if we should preserve client-side cache_control headers
  // Fetch settings from DB to get user preference
  const cacheControlMode = await getCacheControlSettings().catch(() => "auto" as const);
  const connectionCacheOverride = resolveConnectionCacheOverride(credentials?.providerSpecificData);
  const preserveCacheControl = shouldPreserveCacheControl({
    userAgent,
    isCombo,
    comboStrategy,
    targetProvider: provider,
    targetFormat,
    // OpenRouter's anthropic/* models honour cache_control; the model id tells them apart.
    targetModel: effectiveModel,
    settings: { alwaysPreserveClientCache: cacheControlMode },
    connectionCacheOverride,
  });

  if (preserveCacheControl) {
    log?.debug?.(
      "CACHE",
      `Preserving client cache_control (client=${userAgent?.substring(0, 20)}, combo=${isCombo}, strategy=${comboStrategy}, provider=${provider})`
    );
  }

  // extractSystemMessagesToBody + normalizeClaudeUpstreamMessages extracted to
  // chatCore/claudeUpstreamMessages.ts; bind `log` once so the call sites stay byte-identical.
  const normalizeClaudeUpstreamMessages = (
    payload: Record<string, unknown>,
    options?: { preserveToolResultBlocks?: boolean }
  ) =>
    normalizeClaudeUpstreamMessagesFor(
      payload,
      {
        ...options,
        keepMidConversationSystem: keepsMidConversationSystem(provider, effectiveModel),
      },
      log
    );

  try {
    if (nativeCodexPassthrough) {
      translatedBody = { ...body, _nativeCodexPassthrough: true };
      log?.debug?.("FORMAT", "native codex passthrough enabled");
    } else if (isClaudeCodeCompatible) {
      let normalizedForCc = { ...body };

      // Claude Code-compatible providers expect Anthropic Messages-shaped payloads,
      // but we extract only role/text/max_tokens/effort from an OpenAI-like view first.
      if (sourceFormat === FORMATS.CLAUDE && isClaudeCodeSemanticPassthrough) {
        log?.debug?.("FORMAT", "claude-code semantic passthrough enabled for compatible bridge");
      } else if (sourceFormat !== FORMATS.OPENAI) {
        const normalizeToolCallId = getModelNormalizeToolCallId(
          provider || "",
          model || "",
          sourceFormat
        );
        const preserveDeveloperRole = getModelPreserveOpenAIDeveloperRole(
          provider || "",
          model || "",
          sourceFormat
        );
        normalizedForCc = translateRequest(
          sourceFormat,
          FORMATS.OPENAI,
          model,
          { ...body },
          stream,
          credentials,
          provider,
          reqLogger,
          {
            normalizeToolCallId,
            preserveDeveloperRole,
            preserveCacheControl,
            copilotClient: copilotCompatibleReasoning,
            ...reasoningScopeOption,
          }
        );
      }

      ccSessionId = resolveClaudeCodeCompatibleSessionId(clientRawRequest?.headers);
      const ccRequestDefaults = getClaudeCodeCompatibleRequestDefaults(
        credentials?.providerSpecificData
      );
      translatedBody = buildClaudeCodeCompatibleRequest({
        sourceBody: body,
        normalizedBody: normalizedForCc,
        claudeBody: sourceFormat === FORMATS.CLAUDE ? body : null,
        model,
        stream: upstreamStream,
        sessionId: ccSessionId,
        cwd: process.cwd(),
        now: new Date(),
        preserveCacheControl,
        preserveClaudeMessages: sourceFormat === FORMATS.CLAUDE && isClaudeCodeSemanticPassthrough,
        summarizeThinking: ccRequestDefaults.summarizeThinking === true,
      });
      log?.debug?.("FORMAT", "claude-code-compatible bridge enabled");

      if (isClaudeCodeSemanticPassthrough) {
        // Semantic passthrough: only lift system/developer role messages
        // without converting file/document blocks, tool history, etc.
        extractSystemRoleMessages(translatedBody);
      } else {
        // Non-CC path: full normalization including content type conversion.
        normalizeClaudeUpstreamMessages(translatedBody, { preserveToolResultBlocks: true });
      }
    } else if (isClaudePassthrough) {
      // Pure passthrough: forward the body as-is without OpenAI round-trip.
      // The Claude→OpenAI→Claude double translation was lossy and corrupted
      // payloads at high context (150+ msgs, 100+ tools).
      // Claude Code sends well-formed Messages API payloads — trust them
      // regardless of combo strategy or cache_control settings.
      translatedBody = { ...body };
      // Claude-format providers other than Anthropic's own (MiniMax, GLM, Kimi coding) refuse
      // Claude Code's inline tool_addition blocks; this path skips translateRequest, which moves
      // them into tools[] everywhere else (copy-on-write, unchanged for Anthropic-native targets).
      translatedBody = hoistDeferredToolsForTarget(translatedBody, provider);
      translatedBody._disableToolPrefix = true;

      // A Claude Code client's own per-turn billing line breaks a non-Anthropic host's
      // prompt-cache prefix and means nothing to it.
      if (shouldDropBillingLine(provider, effectiveModel)) {
        dropBillingLine(translatedBody);
      }

      // Sanitize historical thinking-block signatures for Anthropic-native Claude OAuth.
      // Only Anthropic's first-party API validates these signatures (token-bound); third-party
      // Claude-shape providers do not. See redactPassthroughThinkingSignatures.
      if (provider === "claude") {
        translatedBody.messages = redactPassthroughThinkingSignatures(
          translatedBody.messages,
          DEFAULT_THINKING_CLAUDE_SIGNATURE
        ) as typeof translatedBody.messages;

        // Anthropic API rejects requests with both temperature and top_p.
        // VS Code Claude extension and similar clients send both; strip top_p.
        if (translatedBody.temperature !== undefined && translatedBody.top_p !== undefined) {
          delete translatedBody.top_p;
        }
      }

      // Drop top-level fields Anthropic accepts only with their paired beta
      // (e.g. the auto-mode `safeguards` field without dangerous-tool-use), on
      // the first-party Anthropic passthrough that forwards the body verbatim.
      if (provider === "claude" || provider === "anthropic") {
        stripUnpairedClaudeClientFields(translatedBody, clientRawRequest?.headers ?? null);
        // Anthropic checks every `server_tool_use.id` against `srvtoolu_...`. Blocks another
        // provider wrote in a mixed combo (z.ai `call_...`) would make every later turn a 400.
        translatedBody.messages = dropForeignServerToolUseBlocks(
          translatedBody.messages
        ) as typeof translatedBody.messages;
      }

      // Always extract role:"system" → top-level system.
      // The semantic passthrough correctly skips the Claude→OpenAI→Claude
      // round-trip, but even pure Claude bodies may carry system content as
      // role:"system" messages rather than the top-level system field, which
      // Anthropic's Messages API now rejects with a 400.
      if (isClaudeCodeSemanticPassthrough) {
        // Only lift system/developer messages — preserves Claude Code's
        // native payload structure (documents, tool chains, thinking, etc.)
        extractSystemRoleMessages(translatedBody, {
          keepMidConversation: keepsMidConversationSystem(provider, effectiveModel),
        });
        if (Array.isArray(translatedBody.messages)) {
          translatedBody.messages = splitMisplacedToolResults(
            translatedBody.messages as ClaudeMessage[]
          ) as typeof translatedBody.messages;
        }
      } else {
        normalizeClaudeUpstreamMessages(translatedBody, { preserveToolResultBlocks: true });
        // A client that sends no cache marker at all (Cursor and other Anthropic-format clients)
        // would pay the whole prefix again every turn: add the standard breakpoints, only when
        // the body has none and only for Anthropic-native providers (the helper decides, and
        // copies what it marks). Claude Code manages its own markers: a request of it without
        // any (a one-shot helper call, or prompt caching turned off) is left as sent.
        if (!isClaudeCodeClientRequest(clientRawRequest?.headers ?? null, userAgent)) {
          ensurePassthroughCacheBreakpoints(translatedBody, provider, connectionCacheOverride);
        }
      }

      log?.debug?.("FORMAT", `claude passthrough (preserveCache=${preserveCacheControl})`);

      // Migrate deprecated top-level `output_format` → `output_config.format`.
      // Anthropic returns a 400 on the legacy field; some clients (e.g. ForgeCode)
      // still emit it. Preserves an existing output_config.format if present.
      if (translatedBody.output_format !== undefined) {
        // A copy: output_config may be the caller's object, which a combo sends to its next step.
        const oc =
          translatedBody.output_config && typeof translatedBody.output_config === "object"
            ? { ...(translatedBody.output_config as Record<string, unknown>) }
            : {};
        if (oc.format === undefined) oc.format = translatedBody.output_format;
        translatedBody.output_config = oc;
        delete translatedBody.output_format;
      }

      // Third-party Claude endpoints (MiniMax, DeepSeek via aggregators) refuse
      // output_config.format with a 400; the subscription and the API-key provider keep it.
      stripOutputConfigFormatForCompat(translatedBody, provider);
    } else {
      translatedBody = { ...body };

      // Disable the tool-name prefix only for genuine first-party Anthropic.
      // The proxy_ prefix was designed for OpenAI→Claude translation to avoid
      // conflicts with Claude's reserved tool namespace; a real Claude Code
      // client talking to provider "claude" reaches this fallback and must keep
      // its native tool names (turning "Bash" into "proxy_Bash" makes Anthropic
      // reject it). But every OTHER provider that merely targets Claude's wire
      // format is not sending native Claude tools: a third-party client's own
      // ordinary function tool (e.g. a "web_fetch" declared by the client) would
      // pass through unprefixed and collide with Claude's reserved names, so for
      // those providers the prefix must stay on.
      if (shouldDisableClaudeToolPrefix(targetFormat, provider)) {
        translatedBody._disableToolPrefix = true;
      }
      if (targetFormat === FORMATS.CLAUDE) {
        normalizeClaudeUpstreamMessages(translatedBody);
      }

      // OpenAI-compatible providers only support function tools.
      // Non-function tool types (computer, mcp, web_search, custom, etc.) are handled:
      //   - tools with a name → converted to function format in-place before translation
      //   - tools without a name AND without .function → dropped (unconvertible)
      // This must happen before translateRequest, which validates and throws on unknown types.
      // A Responses request keeps its custom, namespace and hosted tools: the Responses
      // translator converts each of them by its own rule.
      if (provider?.startsWith("openai-compatible-") && Array.isArray(translatedBody.tools)) {
        const normalized = normalizeOpenAICompatibleTools(
          translatedBody.tools as Record<string, unknown>[],
          sourceFormat
        );
        translatedBody.tools = normalized.tools;
        const { dropped } = normalized;
        if (dropped > 0) {
          log?.debug?.(
            "TOOLS",
            `Dropped ${dropped} unconvertible tool(s) for openai-compatible provider`
          );
        }
      }

      const normalizeToolCallId = getModelNormalizeToolCallId(
        provider || "",
        model || "",
        sourceFormat
      );
      const preserveDeveloperRole = getModelPreserveOpenAIDeveloperRole(
        provider || "",
        model || "",
        sourceFormat
      );
      translatedBody = translateRequest(
        sourceFormat,
        targetFormat,
        model,
        translatedBody,
        stream,
        credentials,
        provider,
        reqLogger,
        {
          normalizeToolCallId,
          preserveDeveloperRole,
          preserveCacheControl,
          signatureNamespace: connectionId,
          copilotClient: copilotCompatibleReasoning,
          ...reasoningReplayOptions,
          ...(preCompressionBody ? { preCompressionBody } : {}),
        }
      );
    }
  } catch (error) {
    // ── Plugin onError hook ──
    try {
      const { runOnError } = await import("@/lib/plugins/hooks");
      await runOnError(
        { requestId: traceId, body, model, provider, apiKeyInfo, metadata: {} },
        error instanceof Error ? error : new Error(String(error))
      );
    } catch (pluginErr) {
      log?.debug?.(
        "PLUGIN",
        `onError hook error (non-fatal): ${pluginErr instanceof Error ? pluginErr.message : String(pluginErr)}`
      );
    }

    // Nothing has been sent upstream: the fault is the request's (a model name the translator
    // does not take, a body it cannot read), never the account's. The client gets a 400 with
    // the reason, and `requestFault` tells the caller not to mark, cool or lock the account and
    // not to try the request on another one.
    const parsedStatus = Number(error?.statusCode);
    const statusCode =
      Number.isInteger(parsedStatus) && parsedStatus >= 400 && parsedStatus <= 499
        ? parsedStatus
        : HTTP_STATUS.BAD_REQUEST;
    const typed = typeof error?.errorType === "string";
    // An error's message: the client reads its first line only, with no source path or secret.
    const message = sanitizeErrorMessage(
      typed
        ? error?.message || "Invalid request"
        : `TRouteAI could not prepare this request for ${provider || "the provider"}: ${error?.message || String(error)}`
    );
    const errorType = typed ? error.errorType : "invalid_request_error";

    log?.warn?.("TRANSLATE", `Request translation failed: ${error?.message || String(error)}`);

    trackPendingRequest(model, provider, connectionId, false);
    return {
      success: false,
      requestFault: true,
      status: statusCode,
      error: message,
      response: new Response(
        JSON.stringify({
          error: {
            message,
            type: errorType,
            code: errorType,
          },
        }),
        {
          status: statusCode,
          headers: {
            "Content-Type": "application/json",
          },
        }
      ),
    };
  }

  trace("post_translation");

  // Keep the request translator's namespace identities separate from toolNameMap:
  // the latter is a Kiro/Claude passthrough alias channel with string values,
  // while namespace identities carry `{namespace, name}` for the response
  // seam. Extract first because Kiro merge may reuse `_toolNameMap` below.
  // Both channels are read before they are removed: the aliases (string values) restore the
  // tool names a provider had to sanitize, the identities serve the Responses answer.
  const { requestToolIdentityMap, toolNameAliasMap } = extractRequestToolMetadata(translatedBody);

  // Kiro: sanitize tool schemas before dispatch. Kiro returns 400 "Improperly
  // formed request" for unsupported JSON-Schema keywords (anyOf/$ref/if-then,
  // etc.) and tool names >64 chars. Strip those keys and hash-truncate long
  // names; merge the truncated→original nameMap into the existing
  // `_toolNameMap` so kiro-to-openai maps streamed tool-call names back.
  if (targetFormat === FORMATS.KIRO) {
    const kiroTools =
      translatedBody?.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext
        ?.tools;
    if (kiroTools) {
      const { tools: sanitizedKiroTools, nameMap: kiroNameMap } = sanitizeKiroTools(kiroTools);
      translatedBody.conversationState.currentMessage.userInputMessage.userInputMessageContext.tools =
        sanitizedKiroTools;
      if (kiroNameMap.size > 0) {
        const existing =
          translatedBody._toolNameMap instanceof Map
            ? translatedBody._toolNameMap
            : new Map<string, string>();
        kiroNameMap.forEach((original, truncated) => existing.set(truncated, original));
        translatedBody._toolNameMap = existing;
      }
    }
  }

  // Claude: strict Anthropic-compatible gateways (e.g. MiniMax) reject tool
  // definitions that omit the required `type` discriminator with HTTP 400, so default
  // a missing `type` to "custom" before dispatch. The inverse gateways (DeepSeek's
  // Anthropic endpoint, agentrouter) reject an explicit `type: "custom"`, so strip it
  // for those. The helper picks the right direction from the resolved provider.
  if (targetFormat === FORMATS.CLAUDE && Array.isArray(translatedBody.tools)) {
    translatedBody.tools = normalizeClaudeToolsForDispatch(
      translatedBody.tools,
      provider
    ) as typeof translatedBody.tools;
  }

  // Extract toolNameMap for response translation (Claude OAuth)
  const translatedToolNameMap = translatedBody._toolNameMap ?? toolNameAliasMap;
  const nativeClaudeToolNameMap = isClaudePassthrough
    ? buildClaudePassthroughToolNameMap(body)
    : null;
  const toolNameMap = resolveResponseToolNameMap(
    translatedToolNameMap,
    nativeClaudeToolNameMap,
    requestToolIdentityMap
  );
  delete translatedBody._toolNameMap;
  delete translatedBody._disableToolPrefix;

  // Update model in body — use resolved alias so the provider gets the correct model ID
  // Strip provider/alias prefix if it exactly matches the routing prefix so upstream receives the raw model name
  let finalModelToUpstream = effectiveModel;
  // Defense-in-depth: only string-strip when effectiveModel is actually a string.
  // The API guards `model` via Zod (z.string()), but internal callers could pass a
  // non-string and a bare `.startsWith` would crash with `startsWith is not a
  // function`. Hence `?.startsWith?.`.
  if (typeof finalModelToUpstream === "string") {
    if (finalModelToUpstream.startsWith(`${provider}/`)) {
      finalModelToUpstream = finalModelToUpstream.slice(provider.length + 1);
    } else if (alias && finalModelToUpstream.startsWith(`${alias}/`)) {
      finalModelToUpstream = finalModelToUpstream.slice(alias.length + 1);
    }
  }
  translatedBody.model = finalModelToUpstream;

  // A combo/route may substitute the upstream model AFTER the client chose its
  // `thinking` value. Claude Code sends `thinking:{type:"disabled"}` for internal calls,
  // which claude-fable-5 (adaptive-only) rejects with a 400. Drop the now-invalid value
  // when the resolved target model rejects it; models that accept `disabled` are untouched.
  if (typeof finalModelToUpstream === "string") {
    translatedBody = normalizeThinkingForModel(translatedBody, finalModelToUpstream, provider);
    // Claude Opus 4.7+/Fable 5 removed manual extended thinking: `thinking.type:"enabled"`
    // or any `thinking.budget_tokens` is a hard 400. Collapse any manual thinking that
    // reached this point (passthrough legacy shape, reasoning_effort buckets, per-model
    // defaults) to `{type:"adaptive"}` — effort stays on `output_config.effort`. Keyed on
    // the resolved upstream model, so it covers every routing mode. See claudeAdaptiveThinking.ts.
    translatedBody = normalizeClaudeAdaptiveThinking(translatedBody, finalModelToUpstream);
    // Opus 5 allows disabled thinking only through high effort on Anthropic's direct
    // Messages API. The helper scopes this constraint to `anthropic` and `claude`;
    // GitHub Copilot and Claude Web use separate upstream contracts.
    translatedBody = normalizeClaudeDisabledThinkingEffort(
      translatedBody,
      finalModelToUpstream,
      provider
    );
    // Claude Haiku rejects `thinking.type:"adaptive"` and `output_config.effort`
    // (both Sonnet 4.6 / Opus 4.5+ only). Several paths can still emit those
    // shapes on a Haiku target — native passthrough, reasoning_effort buckets,
    // per-model defaults — so collapse them to a Haiku-valid shape here, after
    // model substitution.. See
    // services/claudeHaikuConstraints.ts.
    translatedBody = normalizeClaudeHaikuConstraints(translatedBody, finalModelToUpstream);
    // Per-model default reasoning_effort, injected only when the request
    // carries no reasoning field of any shape — an explicit client/combo-leg value
    // always wins. Scoped to the OpenAI Chat Completions dispatch shape (the shape
    // `reasoning_effort` is native to); unset ModelSpec.defaultReasoningEffort is a
    // no-op. `modelInfo.resolvedThinkingEffort` — set when the request's model
    // id carried a `<prefix>/<model>-{effort}` synced-model alias suffix
    // (`src/sse/services/model.ts`) — takes priority over the static per-model default.
    // See open-sse/services/defaultReasoningEffort.ts.
    if (targetFormat === FORMATS.OPENAI) {
      translatedBody = applyDefaultReasoningEffort(
        translatedBody,
        finalModelToUpstream,
        (modelInfo as { resolvedThinkingEffort?: string })?.resolvedThinkingEffort
      );
    }
  }

  // Xiaomi MiMo controls reasoning ONLY via `thinking:{type:"enabled"|"disabled"}` and
  // rejects unknown/extra params with a strict "400 Param Incorrect". Map TRouteAI's
  // OpenAI reasoning signals onto that native shape: reduce any thinking object to
  // `{type}` and drop `reasoning_effort`/`reasoning`. See services/mimoThinking.ts.
  if (provider === "xiaomi-mimo") {
    translatedBody = normalizeMimoThinking(translatedBody);
  }

  // opencode-go backed providers (ollama-cloud, opencode-go, opencode,
  // opencode-zen) use a Go ChatCompletionRequest struct where `reasoning`
  // is typed as openai.Reasoning (a structured type). A boolean
  // `reasoning: true/false` — valid per the OpenAI API — causes a 400
  // "json: cannot unmarshal bool into Go struct field" on the Go side.
  // Strip the boolean before forwarding. See opencodeReasoningSanitizer.ts.
  if (isOpencodeGoProvider(provider)) {
    translatedBody = stripBooleanReasoning(translatedBody);
  }

  const previousResponseIdPolicy = applyResponsesPreviousResponseIdPolicy(translatedBody, {
    mode: settings.responsesPreviousResponseIdMode,
    sourceFormat,
    targetFormat,
    credentials,
  });
  translatedBody = previousResponseIdPolicy.body as typeof translatedBody;

  // Prevent output_config.effort from overriding effort encoded in model name (Codex)
  if (provider === "codex" || provider?.startsWith("codex")) {
    const hasEffortSuffix = finalModelToUpstream.match(/-(low|medium|high|xhigh)$/i);
    if (
      hasEffortSuffix &&
      translatedBody.output_config &&
      typeof translatedBody.output_config === "object"
    ) {
      const oc = translatedBody.output_config as Record<string, unknown>;
      if (oc.effort) {
        log?.warn?.(
          "PARAMS",
          `Stripped output_config.effort="${oc.effort}" because model "${finalModelToUpstream}" already encodes effort`
        );
        delete oc.effort;
        if (Object.keys(oc).length === 0) {
          delete translatedBody.output_config;
        }
      }
    }
  }

  // Strip unsupported parameters for reasoning models (o1, o3, etc.) and any
  // provider that can't accept them at all (e.g. AI Horde's raw completion
  // backends). When "tools" is among them, also flattens leftover
  // tool_calls/tool-result messages in history (from a combo failover away
  // from a tool-capable model) — those message shapes break non-tool-calling
  // backends just as much as a live `tools` param does.
  const unsupported = getUnsupportedParams(provider, model);

  // Direct/pinned requests (isCombo: false) have no other target to fail
  // over to. Combo requests are already kept off a tool-incapable target by
  // filterTargetsByRequestCompatibility before ever reaching this point, so
  // this only fires for the case that filter can't protect: a client
  // explicitly asking for this exact model. A clear error beats a 200 that
  // silently can't do what was asked (the model narrates a fake tool call
  // instead — live incident: AI Horde/Behemoth-X-123B).
  const toolCallingCheck = checkToolCallingRequiredButUnsupported(
    translatedBody,
    unsupported,
    isCombo,
    model
  );
  if (toolCallingCheck.blocked) {
    trackPendingRequest(model, provider, connectionId, false);
    return createErrorResult(400, toolCallingCheck.message!, null, "tool_calling_not_supported");
  }

  if (unsupported.length > 0) {
    const { strippedParams } = stripUnsupportedParams(translatedBody, unsupported);
    if (strippedParams.length > 0) {
      log?.warn?.(
        "PARAMS",
        `Stripped unsupported params for ${model}: ${strippedParams.join(", ")}`
      );
    }
  }

  // GPT-5 reasoning models (openai Chat Completions) reject temperature/top_p with a 400
  // whenever a reasoning effort is active, yet accept them under reasoning_effort=none (the
  // GPT-5.1+ default). A static unsupportedParams list can't express that, so strip sampling
  // conditionally here. The codex Responses path is already covered by the executor allowlist.
  translatedBody = stripGpt5SamplingWhenReasoning(
    translatedBody,
    provider,
    finalModelToUpstream,
    log
  );

  // GPT-5.x reasoning models on the raw openai Chat Completions surface reject function
  // `tools` combined with an active `reasoning_effort`: HTTP 400 "Function tools with
  // reasoning_effort are not supported ... Please use /v1/responses instead." This used to
  // be true for every GPT-5.x model on the plain `openai` provider, but targetFormat
  // "openai-responses" on GPT_5_6_API_CAPABILITIES now routes the GPT-5.6 family to
  // /v1/responses instead, which accepts tools + reasoning natively — so the strip must not
  // fire there. Pass the already-resolved `targetFormat` so the guard gates on the actual
  // upstream surface for this request instead of a model-name list.
  translatedBody = stripGpt5ReasoningWhenTools(
    translatedBody,
    provider,
    finalModelToUpstream,
    targetFormat,
    log
  );

  // Rename max_tokens to max_completion_tokens if not supported
  if (!supportsMaxTokens({ provider, model })) {
    if (translatedBody.max_tokens !== undefined) {
      if (translatedBody.max_completion_tokens === undefined) {
        translatedBody.max_completion_tokens = translatedBody.max_tokens;
      }
      delete translatedBody.max_tokens;
      log?.debug?.("PARAMS", `Renamed max_tokens to max_completion_tokens for ${model}`);
    }
  } else if (translatedBody.max_completion_tokens !== undefined) {
    // Symmetric case: some providers/models (e.g. Volcengine Ark /
    // DeepSeek) only document the legacy `max_tokens` field and silently
    // ignore an unrecognized `max_completion_tokens`, so a client sending the
    // newer field alone would have it dropped upstream with no cap applied.
    if (translatedBody.max_tokens === undefined) {
      translatedBody.max_tokens = translatedBody.max_completion_tokens;
    }
    delete translatedBody.max_completion_tokens;
    log?.debug?.("PARAMS", `Renamed max_completion_tokens to max_tokens for ${model}`);
  }

  // OpenAI's `store` parameter is not supported by most compatible providers and breaks them
  if (provider !== "openai" && "store" in translatedBody) {
    delete translatedBody.store;
  }

  // Chat clients may send stream_options.include_usage, but OpenAI Responses
  // upstreams (including Azure AI Foundry /responses) reject stream_options.
  if (targetFormat === FORMATS.OPENAI_RESPONSES && "stream_options" in translatedBody) {
    delete translatedBody.stream_options;
  }

  // Provider-specific max_tokens caps
  // Some providers reject requests when max_tokens exceeds their API limit.
  // Cap before sending to avoid upstream HTTP 400 errors.
  // An Anthropic API key: the model catalog's own output limit for that model, or no cap (the
  // service judges); a fixed number made 128000 into 65536 while a subscription kept 128000.
  const providerCap =
    provider === "anthropic"
      ? catalogMaxOutputTokens(provider, String(translatedBody.model ?? model ?? ""))
      : PROVIDER_MAX_TOKENS[provider];
  if (providerCap) {
    for (const field of ["max_tokens", "max_completion_tokens"] as const) {
      if (typeof translatedBody[field] === "number" && translatedBody[field] > providerCap) {
        log?.debug?.(
          "PARAMS",
          `Capping ${field} from ${translatedBody[field]} to ${providerCap} for ${provider}`
        );
        translatedBody[field] = providerCap;
      }
    }
  }

  // Resolve executor with optional upstream proxy (CLIProxyAPI) routing.
  // mode="native" (default): returns the native executor unchanged.
  // mode="cliproxyapi": returns the CLIProxyAPI executor instead.
  // mode="fallback": returns a wrapper that tries native first, falls back to CLIProxyAPI on 5xx/network errors.

  // Pass the resolved connection's providerSpecificData so a per-connection
  // cliproxyapiMode="claude-native" override can deep-route this single connection
  // through CLIProxyAPI regardless of the provider-level upstream_proxy_config mode.
  const resolveExecutorWithProxy = (prov: string) =>
    resolveExecutorWithProxyFor(
      prov,
      log,
      (credentials?.providerSpecificData as Record<string, unknown> | null | undefined) ?? null
    );

  // === Quota Share enforcement PRE-hook ===
  // Runs after provider/model/credentials/apiKeyInfo are fully resolved,
  // before dispatcher. Fail-open: errors → allow.
  let quotaSoftDeprioritize = false;
  if (apiKeyInfo?.id && credentials?.connectionId) {
    try {
      const { enforceQuotaShare } = await import("@/lib/quota/enforce");
      const decision = await enforceQuotaShare({
        apiKeyId: apiKeyInfo.id,
        connectionId: credentials.connectionId,
        provider: provider ?? "unknown",
        // Resolved model id (post background-redirect / alias) — the same scope the
        // router/log use. Operators configure per-(key,model) caps against THIS id.
        model: model || undefined,
        estimatedCost: {},
      }).catch((err: unknown) => {
        log?.warn?.(
          "QUOTA_SHARE",
          `enforceQuotaShare failed; fail-open: ${err instanceof Error ? err.message : String(err)}`
        );
        return { kind: "allow" as const };
      });

      if (decision.kind === "block") {
        const { buildErrorBody } = await import("../utils/error.ts");
        log?.warn?.(
          "QUOTA_SHARE",
          `[quotaShare] blocked apiKeyId=${apiKeyInfo.id} provider=${provider ?? "unknown"}: ${decision.reason}`
        );
        // Finalize the pending-request slot registered at handler entry — this
        // return path never reaches the upstream, and without the decrement the
        // pending detail lingers as an orphaned status-0 call-log row until the
        // reaper sweeps it (mirrors the other pre-upstream error returns).
        trackPendingRequest(
          model,
          provider,
          connectionId || credentials?.connectionId || null,
          false
        );
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (decision.retryAfterSeconds) {
          headers["Retry-After"] = String(decision.retryAfterSeconds);
        }
        // A result as every other early return gives (the caller read a bare Response as an
        // upstream 429 with no message and cooled the account for every key). Nothing went
        // upstream: "not sent" (RATE_LIMIT_COOLDOWN) lets the caller try another account, or the
        // combo move on, without counting a failure; the client gets the 429 with the reason.
        const errorBody = buildErrorBody(429, decision.reason);
        return {
          success: false,
          status: 429,
          errorCode: "RATE_LIMIT_COOLDOWN",
          error: errorBody.error.message,
          response: new Response(JSON.stringify(errorBody), {
            status: 429,
            headers,
          }),
        };
      }

      if (decision.kind === "allow" && decision.deprioritize) {
        quotaSoftDeprioritize = true;
        log?.info?.(
          "QUOTA_SHARE",
          `[quotaShare] soft deprioritize active for apiKeyId=${apiKeyInfo.id} provider=${provider ?? "unknown"}`
        );
      }
    } catch (err) {
      // Outer fail-open guard — should not be reached (inner .catch covers it)
      log?.warn?.(
        "QUOTA_SHARE",
        `[quotaShare] enforceQuotaShare unexpected error; fail-open: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  // Propagate soft penalty to the current candidate so combo scoring can deprioritize.
  if (quotaSoftDeprioritize && isCombo && comboStepId) {
    try {
      const { setCandidateQuotaSoftPenalty } = await import("../services/combo");
      setCandidateQuotaSoftPenalty(comboExecutionKey, comboStepId, true);
    } catch (err) {
      log?.warn?.(
        "QUOTA_SHARE",
        `[quotaShare] could not set soft penalty on candidate: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  // === /Quota Share enforcement PRE-hook ===

  // Get executor for this provider (with optional upstream proxy routing)
  const executor = await resolveExecutorWithProxy(provider);
  const getExecutionCredentials = () =>
    resolveExecutionCredentialsFor({
      credentials,
      nativeCodexPassthrough,
      endpointPath,
      targetFormat,
      provider,
      ccSessionId,
      modelInfo,
    });

  let onPipelineStreamError: streamFailure.PipelineStreamErrorHandler | null = null;
  let onClientDisconnectFinalize:
    ((event: { reason: string; duration: number }) => boolean) | null = null;

  // Create stream controller for disconnect detection
  const streamController = createStreamController({
    onDisconnect: (event) => {
      let finalized = false;
      try {
        finalized = onClientDisconnectFinalize?.(event) === true;
      } catch {}
      if (!finalized) {
        try {
          finalizePendingScope(pendingScope, {
            status: 499,
            error: `Client disconnected: ${event.reason}`,
            errorCode: "client_disconnected",
          });
          finalized = true;
        } catch {}
      }
      try {
        onDisconnect?.(event);
      } catch {}
      return finalized;
    },
    onError: (event) => onPipelineStreamError?.(event),
    provider,
    model,
    connectionId,
    clientResponseFormat,
    clientAbortSignal: clientRawRequest?.signal,
  });

  const dedupRequestBody = { ...translatedBody, model: `${provider}/${model}`, stream };
  const dedupEnabled = shouldDeduplicate(dedupRequestBody);
  const dedupHash = dedupEnabled ? computeRequestHash(dedupRequestBody) : null;

  const executeProviderRequest = async (modelToCall = effectiveModel, allowDedup = false) => {
    const execute = async () => {
      // Upstream body preparation extracted to chatCore/upstreamBody.ts (first internal
      // sub-slice of executeProviderRequest); produces the body sent upstream (payload rules +
      // tool-limit truncation + prompt_cache_key injection).
      let bodyToSend = await prepareUpstreamBody({
        translatedBody,
        modelToCall,
        provider,
        targetFormat,
        credentials,
        log,
        bypassDefaultToolLimit: isOpencodeClient,
      });

      updatePendingScope(pendingScope, {
        providerRequest: bodyToSend,
        stage: "payload_prepared",
      });

      let releaseRawResultAccountSemaphore = () => {};
      try {
        const rawResult = await (async () => {
          let attempts = 0;
          const isModelScopeForRequest = isModelScope();
          const maxAttempts = isModelScopeForRequest ? 3 : provider === "codex" ? 3 : 1;

          // ── Codex 429 account-rotation state ─────────────────────────────────
          // Track excluded connection IDs for codex failover across attempts.
          const codexExcludedIds: string[] = [];
          // Derive session affinity key once for codex failover (used to clear affinity on 429).
          const codexSessionAffinityKey =
            provider === "codex"
              ? (extractSessionAffinityKey(body, clientRawRequest?.headers) ?? null)
              : null;

          while (attempts < maxAttempts) {
            trace("pre_executor", { attempt: attempts });
            updatePendingScope(pendingScope, {
              stage: "sending_to_provider",
            });
            const execCreds = getExecutionCredentials();
            const attemptConnectionId = execCreds?.connectionId || connectionId;
            const accountSemaphoreMaxConcurrency = resolveAccountSemaphoreMaxConcurrency(execCreds);
            const accountSemaphoreKey = resolveAccountSemaphoreKey({
              provider,
              model: modelToCall,
              connectionId: attemptConnectionId,
              credentials: execCreds,
            });

            trace("pre_semaphore", {
              semaphoreKey: accountSemaphoreKey,
              max: accountSemaphoreMaxConcurrency,
            });
            if (accountSemaphoreKey && accountSemaphoreMaxConcurrency != null) {
              updatePendingScope(pendingScope, {
                stage: "waiting_account_slot",
              });
            }
            const releaseAccountSemaphore =
              accountSemaphoreKey && accountSemaphoreMaxConcurrency != null
                ? await acquireAccountSemaphore(accountSemaphoreKey, {
                    maxConcurrency: accountSemaphoreMaxConcurrency,
                    signal: streamController.signal,
                  })
                : () => {};
            trace("post_semaphore");
            updatePendingScope(pendingScope, {
              stage: "waiting_rate_limit",
            });

            try {
              trace("pre_rate_limit", { connectionId: attemptConnectionId });
              const rawExecutorResult = await withRateLimit(
                provider,
                attemptConnectionId,
                modelToCall,
                async () => {
                  trace("inside_rate_limit", { connectionId: attemptConnectionId });
                  updatePendingScope(pendingScope, {
                    stage: "rate_limit_slot_acquired",
                  });
                  return executeWithUpstreamStartTimeout({
                    executor,
                    provider,
                    model: modelToCall,
                    signal: streamController.signal,
                    log,
                    body: bodyToSend,
                    execute: (signal) =>
                      runWithCapture(providerRequestCapture, () =>
                        executor.execute({
                          model: modelToCall,
                          body: bodyToSend,
                          stream: upstreamStream,
                          credentials: execCreds,
                          signal,
                          log,
                          extendedContext,
                          upstreamExtraHeaders: buildUpstreamHeadersForExecute(modelToCall),
                          clientHeaders: buildExecutorClientHeaders(
                            clientRawRequest?.headers,
                            userAgent
                          ),
                          clientResponseFormat,
                          onCredentialsRefreshed,
                          skipUpstreamRetry,
                          contextEditing: { enabled: contextEditingEnabled },
                        })
                      ),
                  });
                },
                streamController.signal,
                true,
                // Prompt-token estimate for the TPM/TPD budget. The real total
                // isn't known until the (possibly streaming) response finishes;
                // prompt tokens dominate the budget and under-counting only ever
                // relaxes the limiter, never fabricating a false 429.
                estimateInputTokens(bodyToSend)
              );
              const res = normalizeExecutorResult(rawExecutorResult);
              trace("post_executor", { status: res?.response?.status });

              // Track Gemini RPM + RPD request counts for 429 classification
              if (provider === "gemini") {
                incrementRequestCount(modelToCall);
              }

              updatePendingScope(pendingScope, {
                stage: "provider_response_started",
              });

              if (res.response.status === 401 && execCreds?.connectionId) {
                recordKeyHealthStatus(401, execCreds);
              }

              if (isModelScope() && res.response.status === 429 && attempts < maxAttempts - 1) {
                const bodyPeek = await res.response
                  .clone()
                  .text()
                  .catch(() => "");
                const normalizedHeaders = normalizeHeaders(res.response.headers);
                const decision = classifyModelScope429(bodyPeek, normalizedHeaders);
                if (decision.retryable) {
                  const delay = getModelScopeRetryDelayMs(normalizedHeaders, attempts);
                  log?.warn?.(
                    "MODELSCOPE_RETRY",
                    `429 ${decision.kind}; retrying in ${delay}ms (model remaining: ${decision.snapshot.modelRemaining ?? "unknown"})`
                  );
                  releaseAccountSemaphore();
                  await new Promise((r) => setTimeout(r, delay));
                  attempts++;
                  continue;
                }
              }

              // Codex 429 account-rotation failover (disabled for context-relay so combo.ts can inject handoff)
              if (
                provider === "codex" &&
                comboStrategy !== "context-relay" &&
                res.response.status === 429 &&
                attempts < maxAttempts - 1
              ) {
                const failedConnectionId =
                  execCreds?.connectionId || credentials?.connectionId || connectionId;
                const normalizedHeaders = normalizeHeaders(res.response.headers);
                const retryAfterHeader = normalizedHeaders["retry-after"] ?? null;
                const retryAfterMs = retryAfterHeader
                  ? Number.parseFloat(retryAfterHeader) * 1000
                  : null;

                log?.warn?.(
                  "CODEX_FAILOVER",
                  `429 on connection ${String(failedConnectionId).slice(0, 8)} (attempt ${attempts + 1}/${maxAttempts}), rotating account`
                );

                // Mark only the current Codex model scope as rate-limited.
                if (failedConnectionId) {
                  await markCodexScopeRateLimited({
                    failedConnectionId: String(failedConnectionId),
                    model: modelToCall || model || requestedModel || null,
                    rateLimitedUntil: new Date(Date.now() + (retryAfterMs || 60_000)).toISOString(),
                    credentials,
                  });
                  // Fix B: also persist the cooldown to
                  // `provider_connections.rate_limited_until`. Without this,
                  // the Codex 429 cascade survives the current request (via
                  // `markCodexScopeRateLimited`'s in-memory Map) but is lost
                  // on process restart — the same exhausted Codex key is
                  // re-picked on the very next request. Mirrors
                  // `open-sse/executors/antigravity.ts:343`.
                  // Best-effort: never crash the chat path on DB write failure.
                  try {
                    const { setConnectionRateLimitUntil } = await import("@/lib/db/providers");
                    const untilMs = Date.now() + (retryAfterMs || 60_000);
                    setConnectionRateLimitUntil(String(failedConnectionId), untilMs);
                  } catch {
                    // ignore — best effort
                  }
                  if (!codexExcludedIds.includes(String(failedConnectionId))) {
                    codexExcludedIds.push(String(failedConnectionId));
                  }
                }

                // Clear session affinity so next request won't be pinned to the failing account
                if (codexSessionAffinityKey) {
                  try {
                    deleteSessionAccountAffinity(codexSessionAffinityKey, "codex");
                  } catch {
                    // best-effort
                  }
                }

                // Fetch next available codex connection (excluding all previously failed ones)
                const nextCreds = await getProviderCredentials(
                  "codex",
                  null,
                  null,
                  modelToCall || model || requestedModel || null,
                  {
                    excludeConnectionIds: [...codexExcludedIds],
                  }
                ).catch(() => null);

                if (!nextCreds || nextCreds.allRateLimited) {
                  log?.warn?.("CODEX_FAILOVER", "No more codex accounts available — returning 429");
                  if (stream) {
                    releaseAccountSemaphore();
                    return {
                      ...res,
                      _executionCredentials: execCreds,
                    };
                  }
                  return {
                    ...res,
                    _accountSemaphoreRelease: releaseAccountSemaphore,
                    _executionCredentials: execCreds,
                  };
                }

                const newConnectionId = nextCreds.connectionId;
                log?.info?.(
                  "CODEX_FAILOVER",
                  `Rotating codex account: ${String(failedConnectionId).slice(0, 8)} → ${newConnectionId.slice(0, 8)} (attempt ${attempts + 2}/${maxAttempts})`
                );

                logAuditEvent({
                  action: "codex.account_rotation",
                  actor: apiKeyInfo?.name || "system",
                  target: newConnectionId,
                  details: {
                    failed_connection_id: failedConnectionId,
                    new_connection_id: newConnectionId,
                    attempt: attempts + 1,
                    retry_after_ms: retryAfterMs,
                  },
                });

                // Update credentials in-place so getExecutionCredentials() picks up the new account
                Object.assign(credentials, nextCreds);

                releaseAccountSemaphore();
                attempts++;
                continue;
              }

              // For streaming: release the semaphore when the client drains or cancels the stream.
              if (stream) {
                const originalBody = res.response.body;
                if (!originalBody) {
                  releaseAccountSemaphore();
                  return res;
                }

                // Opt-in transparent stream recovery (free-claude-code port, default OFF).
                // Only engages for a successful (2xx) stream — an error body must never be
                // held or replayed. Setting is read once here from the cached resolved
                // resilience settings; the default path is byte-for-byte unchanged.
                const okStatus = res.response.status >= 200 && res.response.status < 300;
                let streamRecoveryEnabled = false;
                let continueMidStreamEnabled = false;
                if (okStatus) {
                  try {
                    // Reuse the request-consolidated settings read (see line ~2076) — no
                    // second DB/cache hit. Default OFF when the setting is absent.
                    const sr = resolveResilienceSettings(settings).streamRecovery;
                    // Fail-closed: the agent-goal-policy heuristic may only ADD recovery
                    // when the operator has no explicit configuration. If the operator
                    // explicitly configured stream recovery (env var or DB/settings
                    // override), that value always wins — the goal policy must never
                    // re-enable recovery the operator explicitly turned off.
                    const operatorExplicit = isStreamRecoveryExplicitlyConfigured(settings);
                    const goalOverride = !operatorExplicit && agentGoalPolicy.streamRecoveryEnabled;
                    streamRecoveryEnabled = sr.enabled || goalOverride;
                    continueMidStreamEnabled = sr.continueMidStream === true;
                    if (goalOverride && !sr.enabled) {
                      log?.info?.(
                        "AGENT_GOAL",
                        `agentGoalPolicy override: stream recovery enabled for goal request requestId=${traceId} model=${modelToCall || model || requestedModel || "unknown"}`
                      );
                    }
                  } catch {
                    streamRecoveryEnabled = false;
                    continueMidStreamEnabled = false;
                  }
                }

                let clientBody: ReadableStream<Uint8Array>;
                if (streamRecoveryEnabled) {
                  // Run the SAME upstream (same account/creds) with a given body and return
                  // its 2xx stream, or null. Used both by the early-retry re-open (same body)
                  // and the mid-stream continuation (assistant-prefilled body).
                  const runUpstreamStream = async (
                    body: unknown
                  ): Promise<ReadableStream<Uint8Array> | null> => {
                    try {
                      const retryRaw = await executeWithUpstreamStartTimeout({
                        executor,
                        provider,
                        model: modelToCall,
                        signal: streamController.signal,
                        log,
                        body,
                        execute: (signal) =>
                          runWithCapture(providerRequestCapture, () =>
                            executor.execute({
                              model: modelToCall,
                              body,
                              stream: upstreamStream,
                              credentials: execCreds,
                              signal,
                              log,
                              extendedContext,
                              upstreamExtraHeaders: buildUpstreamHeadersForExecute(modelToCall),
                              clientHeaders: buildExecutorClientHeaders(
                                clientRawRequest?.headers,
                                userAgent
                              ),
                              clientResponseFormat,
                              onCredentialsRefreshed,
                              skipUpstreamRetry,
                              contextEditing: { enabled: contextEditingEnabled },
                            })
                          ),
                      });
                      const retryRes = normalizeExecutorResult(retryRaw);
                      const retryOk =
                        retryRes.response.status >= 200 && retryRes.response.status < 300;
                      if (retryOk && retryRes.response.body) {
                        return retryRes.response.body as ReadableStream<Uint8Array>;
                      }
                      await retryRes.response.body?.cancel().catch(() => {});
                      return null;
                    } catch {
                      return null;
                    }
                  };

                  // Mid-stream continuation: re-request with the partial text as an
                  // assistant prefill. Gated by its own setting and only for OpenAI-compatible
                  // bodies (makeContinuationBody returns null otherwise).
                  const continueStream = continueMidStreamEnabled
                    ? (assistantSoFar: string) => {
                        const continuationBody = makeContinuationBody(
                          bodyToSend as Record<string, unknown>,
                          assistantSoFar
                        );
                        return continuationBody
                          ? runUpstreamStream(continuationBody)
                          : Promise.resolve(null);
                      }
                    : undefined;

                  clientBody = createRecoverableStream(
                    originalBody as ReadableStream<Uint8Array>,
                    () => runUpstreamStream(bodyToSend),
                    {
                      finalize: releaseAccountSemaphore,
                      onRetry: (attempt, err) =>
                        log?.warn?.(
                          "STREAM_RECOVERY",
                          `transparent early-retry ${attempt}/${STREAM_RECOVERY.EARLY_RETRY_MAX} after ${
                            (err as { name?: string })?.name || "truncation"
                          }`
                        ),
                      continueStream,
                      onContinue: (attempt) =>
                        log?.warn?.(
                          "STREAM_RECOVERY",
                          `mid-stream continuation attempt ${attempt}/${STREAM_RECOVERY.EARLY_RETRY_MAX}`
                        ),
                    }
                  );
                } else {
                  clientBody = wrapReadableStreamWithFinalize(
                    originalBody,
                    releaseAccountSemaphore
                  );
                }

                return {
                  ...res,
                  _executionCredentials: execCreds,
                  response: new Response(clientBody, {
                    status: res.response.status,
                    statusText: res.response.statusText,
                    headers: new Headers(normalizeHeaders(res.response.headers)),
                  }),
                };
              }

              return {
                ...res,
                _executionCredentials: execCreds,
                _accountSemaphoreRelease: releaseAccountSemaphore,
              };
            } catch (error) {
              releaseAccountSemaphore();
              throw error;
            }
          }
        })();

        if (stream) {
          return rawResult;
        }

        // Non-stream: release semaphore immediately after reading full response body.
        const status = rawResult.response.status;

        // Use execution credentials captured during request processing
        if (
          rawResult._executionCredentials?.connectionId &&
          rawResult._executionCredentials?.apiKey
        ) {
          recordKeyHealthStatus(status, rawResult._executionCredentials, rawResult.transport);
        }
        releaseRawResultAccountSemaphore =
          typeof rawResult._accountSemaphoreRelease === "function"
            ? rawResult._accountSemaphoreRelease
            : () => {};

        const statusText = rawResult.response.statusText;
        const headersObj = normalizeHeaders(rawResult.response.headers);
        const responseHeaders = new Headers(headersObj);
        stripStaleForwardingHeaders(responseHeaders);
        stripNextMiddlewareControlHeaders(responseHeaders);
        const contentType = (responseHeaders.get("content-type") || "").toLowerCase();
        const payload = await readNonStreamingResponseBody(
          rawResult.response,
          contentType,
          upstreamStream
        );
        releaseRawResultAccountSemaphore();
        releaseRawResultAccountSemaphore = () => {};

        return {
          ...rawResult,
          response: new Response(payload, { status, statusText, headers: responseHeaders }),
          _dedupSnapshot: {
            status,
            statusText,
            headers: (() => {
              const arr: [string, string][] = [];
              responseHeaders.forEach((v, k) => arr.push([k, v]));
              return arr;
            })(),
            payload,
          },
        };
      } catch (error) {
        releaseRawResultAccountSemaphore();
        throw error;
      }
    };

    if (allowDedup && dedupEnabled && dedupHash) {
      const dedupResult = await deduplicate(dedupHash, execute);
      if (dedupResult.wasDeduplicated) {
        log?.debug?.("DEDUP", `Joined in-flight request hash=${dedupHash}`);
      }
      return materializeDeduplicatedExecutionResult(dedupResult.result);
    }

    return execute();
  };

  const registeredProviderRequest =
    translatedBody && typeof translatedBody === "object" && !Array.isArray(translatedBody)
      ? {
          ...(translatedBody as Record<string, unknown>),
          model:
            typeof (translatedBody as Record<string, unknown>).model === "string"
              ? (translatedBody as Record<string, unknown>).model
              : effectiveModel,
          ...(!Array.isArray((translatedBody as Record<string, unknown>).messages) &&
          Array.isArray((body as Record<string, unknown>).messages)
            ? { messages: (body as Record<string, unknown>).messages }
            : {}),
        }
      : translatedBody;

  updatePendingScope(pendingScope, {
    providerRequest: registeredProviderRequest,
  });
  // T5: track which models we've tried for intra-family fallback
  const triedModels = new Set<string>([effectiveModel]);
  let currentModel = effectiveModel;

  // Log start
  appendRequestLog({ model, provider, connectionId, status: "PENDING" }).catch(() => {});

  const msgCount =
    translatedBody.messages?.length ||
    translatedBody.contents?.length ||
    translatedBody.request?.contents?.length ||
    (translatedBody.conversationState?.history?.length ?? 0) +
      (translatedBody.conversationState?.currentMessage ? 1 : 0) ||
    0;
  log?.debug?.("REQUEST", `${provider?.toUpperCase()} | ${model} | ${msgCount} msgs`);

  // ── Tier 2: Authoritative per-model/provider token-limit check (provider now resolved) ──
  if (apiKeyInfo?.id) {
    try {
      const tokenBreach = checkTokenLimits(
        apiKeyInfo.id,
        provider || undefined,
        model || undefined
      );
      if (tokenBreach) {
        const scopeLabel =
          tokenBreach.scopeType === "global"
            ? "account"
            : `${tokenBreach.scopeType} "${tokenBreach.scopeValue}"`;
        // FIX 6: clear the pending request marker before the early return so we do
        // not leak a phantom pending request (start was tracked at line ~1847).
        trackPendingRequest(model, provider, connectionId, false);
        // FIX 5: tag this as a per-API-key token-limit breach (errorCode
        // TOKEN_LIMIT_EXCEEDED) so the combo loop can distinguish it from an
        // upstream 429 and NOT cool shared accounts / retry it transiently.
        return createErrorResult(
          HTTP_STATUS.RATE_LIMITED,
          `Token limit exceeded for ${scopeLabel}: ${tokenBreach.tokensUsed}/${tokenBreach.limitValue} tokens used in the current window. Please try again later.`,
          null,
          "TOKEN_LIMIT_EXCEEDED"
        );
      }
    } catch (err) {
      // Fail-open at Tier 2: Tier 1 already enforced the model/global limit pre-dispatch.
      // A transient counter read error here must not break an otherwise-valid request.
      log?.warn?.("TOKEN_LIMIT", "Tier 2 token-limit check failed; allowing request", { err });
    }
  }

  // ── Gemini pre-dispatch TPM / RPM guard ──────────────────────────────────
  // Avoids guaranteed upstream 429 by checking local sliding-window counters
  // before dispatch. Fail-open: counter errors → allow through.
  if (provider === "gemini") {
    try {
      if (isTpmExhausted(effectiveModel)) {
        trackPendingRequest(model, provider, connectionId, false);
        return createErrorResult(
          HTTP_STATUS.RATE_LIMITED,
          `Gemini TPM rate limit reached for ${effectiveModel}. Please try again later.`,
          null,
          "GEMINI_TPM_EXHAUSTED"
        );
      }
    } catch (err) {
      log?.warn?.("GEMINI_RATE_LIMIT", "Pre-dispatch TPM check failed; allowing request", { err });
    }
  }

  // Execute request using executor (handles URL building, headers, fallback, transform)
  let providerResponse;
  let providerUrl;
  let providerHeaders;
  let finalBody;
  let claudePromptCacheLogMeta = null;

  try {
    const result = await executeProviderRequest(effectiveModel, true);

    providerResponse = result.response;
    providerUrl = result.url;
    providerHeaders = result.headers;
    finalBody = providerRequestCapture.body(result.transformedBody);
    const responseConnectionId = getCurrentConnectionId();
    effectiveServiceTier = resolveEffectiveServiceTier(finalBody);
    claudePromptCacheLogMeta = buildClaudePromptCacheLogMeta(
      targetFormat,
      finalBody,
      providerHeaders,
      clientRawRequest?.headers
    );

    // Log target request (final request to provider)
    reqLogger.logTargetRequest(providerUrl, providerHeaders, finalBody);
    updatePendingScope(pendingScope, {
      providerRequest: finalBody,
      providerUrl,
      stage: "provider_response_started",
    });
    // Update rate limiter from response headers (learn limits dynamically)
    updateFromHeaders(
      provider,
      responseConnectionId,
      providerResponse.headers,
      providerResponse.status,
      model
    );

    // Store rate-limit headers for quota saturation signals
    try {
      const { storeRateLimitHeaders } = await import("@/lib/quota/saturationSignals");
      storeRateLimitHeaders(
        responseConnectionId,
        provider,
        providerResponse.headers as Record<string, string>
      );
    } catch {
      // fail-open: saturation signal is best-effort
    }
  } catch (error) {
    trackPendingRequest(model, provider, connectionId, false);
    if (isSemaphoreCapacityError(error)) {
      appendRequestLog({
        model,
        provider,
        connectionId,
        status: `FAILED ${error.code}`,
      }).catch(() => {});
      const failureMessage = error.message || "Semaphore timeout";
      persistAttemptLogs({
        status: HTTP_STATUS.RATE_LIMITED,
        error: failureMessage,
        providerRequest: finalBody || translatedBody,
        clientResponse: buildErrorBody(HTTP_STATUS.RATE_LIMITED, failureMessage),
        claudeCacheMeta: claudePromptCacheLogMeta,
        cacheSource: "upstream",
      });
      persistFailureUsage(HTTP_STATUS.RATE_LIMITED, error.code);
      const result = stream
        ? createStreamingErrorResult(HTTP_STATUS.RATE_LIMITED, failureMessage, error.code)
        : createErrorResult(HTTP_STATUS.RATE_LIMITED, failureMessage);
      return {
        ...result,
        errorType: "account_semaphore_capacity",
        errorCode: error.code,
      };
    }
    // abort(reason) can reject the upstream fetch with a raw string reason
    // (e.g. "request_signal_aborted") that has no `name`/`status`; classify
    // via isLocalStreamLifecycleError so those map to 499 instead of falling
    // through to the 502 provider-failure default.
    const isRequestAborted = isLocalStreamLifecycleError(error);
    // An unreachable upstream proxy (ECONNREFUSED/ECONNRESET/...) is tagged by
    // proxyFetch.ts (tagProxyUnreachable) with `.errorCode = "proxy_unreachable"` before
    // it reaches this catch. Classify it explicitly to 502 instead of falling through
    // the generic `error.status` branch (a raw connect-refused error has no `.status` at
    // all, so it used to collapse into an ordinary 502/504 the provider-breaker predicate
    // can't tell apart from a per-model 5xx).
    const isProxyUnreachableFailure =
      !isRequestAborted && (error as { errorCode?: unknown })?.errorCode === "proxy_unreachable";
    const errorCode = getUpstreamErrorIdentifier(error);
    const isLocalQueueTimeout = errorCode === "RATE_LIMIT_QUEUE_TIMEOUT";
    // Not sent because this account is still paused after its own 429: report it as the
    // 429 it is (rate limited), so it is not counted as a server failure.
    const isLocalCooldown = errorCode === "RATE_LIMIT_COOLDOWN";
    // Waited past the local queue budget and never sent: the busy 429 with Retry-After.
    const failureStatus = isRequestAborted
      ? 499
      : isLocalCooldown || isLocalQueueTimeout
        ? HTTP_STATUS.RATE_LIMITED
        : isProxyUnreachableFailure
          ? HTTP_STATUS.BAD_GATEWAY
          : error.name === "TimeoutError" || error.name === "BodyTimeoutError"
            ? HTTP_STATUS.GATEWAY_TIMEOUT
            : error.status && typeof error.status === "number"
              ? error.status
              : HTTP_STATUS.BAD_GATEWAY;
    const failureMessage = isRequestAborted
      ? "Request aborted"
      : formatProviderError(error, provider, model, failureStatus);
    const upstreamErrorCode = isProxyUnreachableFailure ? "proxy_unreachable" : errorCode;
    // Tag our own deadline timeouts (fetch-start TimeoutError / body BodyTimeoutError,
    // both surfaced as a 504) as "upstream_timeout" so the cooldown layer can tell a
    // slow-but-not-failed request apart from a real provider 5xx. (Antigravity already
    // tags its pre-response timeout via the code below.)
    const isOwnDeadlineTimeout =
      failureStatus === HTTP_STATUS.GATEWAY_TIMEOUT &&
      (error.name === "TimeoutError" || error.name === "BodyTimeoutError");
    const upstreamErrorType =
      upstreamErrorCode === ANTIGRAVITY_PRE_RESPONSE_TIMEOUT_CODE || isOwnDeadlineTimeout
        ? "upstream_timeout"
        : failureStatus === 401
          ? "authentication_error"
          : undefined;
    appendRequestLog({
      model,
      provider,
      connectionId,
      status: `FAILED ${failureStatus}`,
    }).catch(() => {});
    persistAttemptLogs({
      status: failureStatus,
      error: failureMessage,
      providerRequest: finalBody || translatedBody,
      // On a client-abort (AbortError), the client already disconnected before
      // we ever got here — this body is what we WOULD have sent, not what was
      // actually delivered. Logging it as `clientResponse` is misleading (the
      // dashboard reads that field as "what the client received"), so omit it
      // for this case; `error` above already records the failure reason.
      clientResponse:
        error.name === "AbortError" ? undefined : buildErrorBody(failureStatus, failureMessage),
      claudeCacheMeta: claudePromptCacheLogMeta,
      cacheSource: "upstream",
    });
    if (isRequestAborted) {
      streamController.handleError(error);
      return createErrorResult(499, "Request aborted");
    }
    persistFailureUsage(
      failureStatus,
      upstreamErrorCode || (error instanceof Error && error.name ? error.name : "upstream_error")
    );
    console.log(`${COLORS.red}[ERROR] ${failureMessage}${COLORS.reset}`);
    if (isLocalQueueTimeout) {
      const retryAfterMs = Number((error as { retryAfterMs?: unknown }).retryAfterMs) || 1000;
      const busy = createErrorResult(
        failureStatus,
        failureMessage,
        retryAfterMs,
        upstreamErrorCode,
        "rate_limit_error"
      );
      busy.response.headers.set("Retry-After", String(Math.ceil(retryAfterMs / 1000)));
      return busy;
    }
    if (stream && upstreamErrorCode) {
      const result = createStreamingErrorResult(
        failureStatus,
        failureMessage,
        upstreamErrorCode,
        upstreamErrorType
      );
      return {
        ...result,
        errorType: upstreamErrorType,
        errorCode: upstreamErrorCode,
      };
    }
    return createErrorResult(
      failureStatus,
      failureMessage,
      null,
      upstreamErrorCode,
      upstreamErrorType
    );
  }
  let upstreamErrorParsed = false;
  let parsedStatusCode = providerResponse.status;
  let parsedMessage = "";
  let parsedRetryAfterMs: number | null = null;
  let upstreamErrorBody: unknown = null;

  // Track whether stream_options was present and stripped — if so, 401/403 after
  // that may be from the modification rather than a genuine auth failure, so we
  // skip the credential refresh attempt in that case.
  const hadStreamOptions =
    targetFormat === FORMATS.OPENAI_RESPONSES && "stream_options" in translatedBody;
  if (hadStreamOptions) {
    delete translatedBody.stream_options;
  }

  // An account that signs in with an API key alone has no token to refresh: asking anyway waited
  // through three empty attempts and counted each refused key as a failed refresh of the
  // provider, which blocks the refresh of its other accounts. An account with an access token of
  // its own (Copilot makes a new one from it) and GigaChat (its access token is made from the
  // key) still refresh.
  const isKeyOnlyAccount =
    typeof credentials?.apiKey === "string" &&
    credentials.apiKey.length > 0 &&
    !credentials?.refreshToken &&
    (!credentials?.accessToken || credentials.accessToken === credentials.apiKey) &&
    provider !== "gigachat";

  // A Claude OAuth 403 "Request not allowed" is a per-request refusal, not a token problem, so a
  // refresh + resend would only fail again. Only a Claude 403 is read, never the normal path.
  const isRequestNotAllowed403 = await isClaudeRequestNotAllowed403(
    providerResponse,
    provider,
    credentials
  );

  // Handle 401/403 - try token refresh using executor
  if (
    (providerResponse.status === HTTP_STATUS.UNAUTHORIZED ||
      providerResponse.status === HTTP_STATUS.FORBIDDEN) &&
    !hadStreamOptions && // Skip refresh if failure may be from stream_options removal, not auth
    !isKeyOnlyAccount &&
    !isRequestNotAllowed403
  ) {
    // Fix A: wrap refreshCredentials in runWithOnPersist so the persist callback
    // executes INSIDE the per-connection mutex held by getAccessToken. This makes
    // [network refresh + DB write + outer-state mutation] one atomic step and
    // prevents concurrent requests from reading a stale refreshToken before the
    // DB has been updated (refresh_token_reused on Codex/OpenAI).
    //
    // Not every executor routes refresh through getAccessToken (e.g. github.ts
    // calls refreshCopilotToken directly). When the persistFn doesn't fire from
    // inside getAccessToken, we still need to do the credentials mutation + user
    // callback after refreshCredentials returns. The `persistFnRan` flag tracks
    // which path executed so we don't double-fire (race-prone) or skip (regression).
    // Front 3: remember the refresh_token we are about to present so that, if the
    // refresh fails as unrecoverable, we can tell a genuine death apart from a
    // stale-token reuse that a concurrent/sibling refresh already rotated past.
    const attemptedRefreshToken =
      typeof credentials?.refreshToken === "string" ? credentials.refreshToken : null;
    let persistFnRan = false;
    const persistFn = onCredentialsRefreshed
      ? async (refreshResult: Record<string, unknown>) => {
          persistFnRan = true;
          // Mutate the shared credentials object so subsequent executor calls
          // in this request see the new tokens. Runs INSIDE the mutex.
          Object.assign(credentials, refreshResult);
          await onCredentialsRefreshed(refreshResult);
        }
      : undefined;

    // Build a compare-and-swap reread so getAccessToken can skip the persist if a
    // concurrent writer (sibling request / HealthCheck / replica) already rotated this
    // connection's refresh_token past the one we presented — overwriting would revert it
    // and revoke the token family. No connectionId ⇒ no guard (behavior unchanged).
    const casConnectionId =
      typeof credentials?.connectionId === "string" ? credentials.connectionId.trim() : "";
    const casReread = casConnectionId
      ? async () => {
          const latest = await getProviderConnectionById(casConnectionId);
          return typeof latest?.refreshToken === "string" ? latest.refreshToken : null;
        }
      : null;

    const newCredentials = (await refreshWithRetry(
      () =>
        runWithCasGuard(
          casReread ? { expectedRefreshToken: attemptedRefreshToken, reread: casReread } : null,
          () => runWithOnPersist(persistFn, () => executor.refreshCredentials(credentials, log))
        ),
      3,
      log,
      provider // Explicitly pass the provider to avoid universally tripping the "unknown" circuit breaker
    )) as null | {
      accessToken?: string;
      copilotToken?: string;
    };

    if (newCredentials?.accessToken || newCredentials?.copilotToken) {
      log?.info?.("TOKEN", `${provider?.toUpperCase()} | refreshed`);

      // Fall back to post-mutex mutation only for executors that don't route
      // through getAccessToken (and therefore never fire onPersist). For
      // executors that DO route through it (Codex, Claude, Gemini, etc.) the
      // mutation already happened atomically inside the mutex.
      if (!persistFnRan) {
        Object.assign(credentials, newCredentials);
        if (onCredentialsRefreshed) {
          await onCredentialsRefreshed(newCredentials);
        }
      }

      // Retry with new credentials — model + extra headers follow translatedBody.model so they
      // stay aligned if this block ever runs after a path that mutates body.model (e.g. fallback).
      try {
        const retryModelId = String(translatedBody.model || effectiveModel);
        const retryResult = await runWithCapture(providerRequestCapture, () =>
          executor.execute({
            model: retryModelId,
            body: translatedBody,
            stream: upstreamStream,
            credentials: getExecutionCredentials(),
            signal: streamController.signal,
            log,
            extendedContext,
            upstreamExtraHeaders: buildUpstreamHeadersForExecute(retryModelId),
            clientHeaders: buildExecutorClientHeaders(clientRawRequest?.headers, userAgent),
            clientResponseFormat,
            onCredentialsRefreshed,
            skipUpstreamRetry: isCombo,
            contextEditing: { enabled: contextEditingEnabled },
          })
        );

        if (retryResult.response.ok) {
          providerResponse = retryResult.response;
          providerUrl = retryResult.url;
          providerHeaders = new Headers(retryResult.headers || {});
          finalBody = providerRequestCapture.body(retryResult.transformedBody);
          reqLogger.logTargetRequest(providerUrl, providerHeaders, finalBody);
          updatePendingScope(pendingScope, {
            providerRequest: finalBody,
            providerUrl,
            stage: "provider_response_started",
          });
          upstreamErrorParsed = false; // Reset since new response is OK
        } else {
          providerResponse = retryResult.response;
          upstreamErrorParsed = false; // Let it be parsed downstream
        }
      } catch (retryErr) {
        // Refresh succeeded but the retry leg failed (network blip, AbortError,
        // executor throw). Don't swallow — the operator-visible signal "the user
        // saw 401 even though auth was actually fixed" is much more confusing
        // than the original 401 alone. Surface at error level with sanitization.
        log?.error?.(
          "TOKEN",
          `${provider?.toUpperCase()} | retry after refresh failed: ${sanitizeErrorMessage(retryErr)}`
        );
      }
    } else {
      log?.warn?.("TOKEN", `${provider?.toUpperCase()} | refresh failed`);
      if (isUnrecoverableRefreshError(newCredentials) && onCredentialsRefreshed) {
        // Front 3 (reuse-race tolerance): before deactivating, re-read the DB.
        // If a sibling/concurrent refresh already rotated this connection's
        // refresh_token (common for Codex/OpenAI under one shared Auth0 client),
        // the failure we saw was a stale-token reuse — the account is healthy
        // with the newer token, so keep it active instead of killing it.
        let alreadyRotated = false;
        if (typeof connectionId === "string" && connectionId && attemptedRefreshToken) {
          try {
            const latest = await getProviderConnectionById(connectionId);
            if (wasRefreshTokenRotated(attemptedRefreshToken, latest?.refreshToken)) {
              alreadyRotated = true;
              log?.warn?.(
                "TOKEN",
                `${provider.toUpperCase()} | refresh_token already rotated by a concurrent refresh — keeping connection active`
              );
            }
          } catch {
            // DB read failed — fall through to the safe default (deactivate).
          }
        }
        if (!alreadyRotated) {
          await onCredentialsRefreshed({ testStatus: "expired", isActive: false });
        }
      }
    }
  }

  await persistCodexQuotaState(normalizeHeaders(providerResponse.headers), providerResponse.status);

  // Usage-limit windows from the response headers (Claude: anthropic-ratelimit-unified-*).
  // Memory update only (a DB row only when the account becomes blocked or free), so the next
  // request already skips an account whose 5h / weekly window is used up.
  {
    const usageConnectionId = getCurrentConnectionId();
    if (usageConnectionId) {
      try {
        applyUnifiedUsageHeaders(
          usageConnectionId,
          provider,
          normalizeHeaders(providerResponse.headers)
        );
      } catch (err) {
        log?.debug?.(
          "QUOTA",
          `Could not read usage headers: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  // Check provider response - return error info for fallback handling
  providerFailure: if (!providerResponse.ok) {
    trackPendingRequest(model, provider, connectionId, false);

    let statusCode = providerResponse.status;
    let message = "";
    let retryAfterMs: number | null = null;
    let upstreamErrorCode: string | undefined;
    let upstreamErrorType: string | undefined;

    if (upstreamErrorParsed) {
      statusCode = parsedStatusCode;
      message = parsedMessage;
      retryAfterMs = parsedRetryAfterMs;
    } else {
      const details = await parseUpstreamError(providerResponse, provider);
      statusCode = details.statusCode;
      message = details.message;
      retryAfterMs = details.retryAfterMs;
      upstreamErrorBody = details.responseBody;
      upstreamErrorCode = details.errorCode as string | undefined;
      upstreamErrorType = details.errorType as string | undefined;
    }

    const signatureRecovery = await recoverAnthropicThinkingSignature({
      provider,
      statusCode,
      message,
      body: translatedBody,
      execute: async (recoveryBody) => {
        translatedBody = recoveryBody as typeof translatedBody;
        return executeProviderRequest(currentModel, false);
      },
      parseError: (response) => parseUpstreamError(response, provider),
    });
    if (signatureRecovery.attempted && signatureRecovery.execution) {
      providerResponse = signatureRecovery.execution.response;
      if (signatureRecovery.succeeded) {
        providerUrl = signatureRecovery.execution.url;
        providerHeaders = signatureRecovery.execution.headers;
        finalBody = providerRequestCapture.body(signatureRecovery.execution.transformedBody);
        reqLogger.logTargetRequest(providerUrl, providerHeaders, finalBody);
        updatePendingScope(pendingScope, {
          providerRequest: finalBody,
          providerUrl,
          stage: "provider_response_started",
        });
        log?.info?.(
          "THINKING_SIGNATURE",
          `Recovered ${provider}/${currentModel} after one historical-thinking retry`
        );
      } else if (signatureRecovery.error) {
        statusCode = signatureRecovery.error.statusCode;
        message = signatureRecovery.error.message;
        retryAfterMs = signatureRecovery.error.retryAfterMs;
        upstreamErrorBody = signatureRecovery.error.responseBody;
        upstreamErrorCode = signatureRecovery.error.errorCode as string | undefined;
        upstreamErrorType = signatureRecovery.error.errorType as string | undefined;
      }
    }

    if (signatureRecovery.succeeded) break providerFailure;

    // Classify provider errors and persist terminal account states.
    let errorType = classifyProviderError(statusCode, message, provider);
    if (statusCode === 429 && isModelScope()) {
      const decision = classifyModelScope429(message, normalizeHeaders(providerResponse.headers));
      errorType =
        decision.kind === "quota_exhausted"
          ? PROVIDER_ERROR_TYPES.QUOTA_EXHAUSTED
          : PROVIDER_ERROR_TYPES.RATE_LIMITED;
      log?.warn?.(
        "MODELSCOPE_429",
        `${decision.kind} (model remaining: ${decision.snapshot.modelRemaining ?? "unknown"}, total remaining: ${decision.snapshot.totalRemaining ?? "unknown"})`
      );
    }
    const errorConnectionId = getCurrentConnectionId();
    if (errorConnectionId && errorType) {
      try {
        if (errorType === PROVIDER_ERROR_TYPES.FORBIDDEN) {
          await updateProviderConnection(errorConnectionId, {
            isActive: false,
            testStatus: "banned",
            lastErrorType: errorType,
            lastError: message,
            errorCode: statusCode,
          });
          console.warn(
            `[provider] Node ${errorConnectionId} banned (${statusCode}) — disabling permanently`
          );
        } else if (errorType === PROVIDER_ERROR_TYPES.ACCOUNT_DEACTIVATED) {
          // Plan A: if connection has extra API keys, don't disable — only the failing key is affected.
          // Single-key connections still get disabled as before.
          if (
            connectionHasExtraKeys(
              errorConnectionId,
              (credentials?.providerSpecificData as Record<string, unknown> | undefined)
                ?.extraApiKeys as string[] | undefined
            )
          ) {
            await updateProviderConnection(errorConnectionId, {
              lastErrorType: errorType,
              lastError: message,
              errorCode: statusCode,
            });
            console.warn(
              `[provider] Node ${errorConnectionId} account deactivated (${statusCode}) — has extra keys, keeping connection active`
            );
          } else {
            await updateProviderConnection(errorConnectionId, {
              isActive: false,
              testStatus: "deactivated",
              lastErrorType: errorType,
              lastError: message,
              errorCode: statusCode,
            });
            console.warn(
              `[provider] Node ${errorConnectionId} account deactivated (${statusCode}) — disabling permanently`
            );
          }
        } else if (errorType === PROVIDER_ERROR_TYPES.QUOTA_EXHAUSTED) {
          // Providers with per-model quotas — lock the model only, not the connection
          const quotaCooldownMs = retryAfterMs || COOLDOWN_MS.rateLimit;
          const accountSemaphoreKey = resolveAccountSemaphoreKey({
            provider,
            model: currentModel,
            connectionId: errorConnectionId,
            credentials,
          });
          if (accountSemaphoreKey) {
            markAccountSemaphoreBlocked(accountSemaphoreKey, quotaCooldownMs);
          }
          if (isModelScope() && errorConnectionId) {
            lockModel(provider, errorConnectionId, model, "quota_exhausted", quotaCooldownMs);
            console.warn(
              `[provider] Node ${errorConnectionId} ModelScope model quota exhausted (${statusCode}) for ${model} - ${Math.ceil(quotaCooldownMs / 1000)}s (connection stays active)`
            );
          } else if (
            lockModelIfPerModelQuota(
              provider,
              errorConnectionId,
              model,
              "quota_exhausted",
              quotaCooldownMs
            )
          ) {
            const quotaScope = getQuotaScopeLabelForProvider(provider, model);
            console.warn(
              `[provider] Node ${errorConnectionId} ${quotaScope}-only quota exhausted (${statusCode}) for ${model} - ${Math.ceil(quotaCooldownMs / 1000)}s (cooldown_scope=${quotaScope}, ttl_source=${retryAfterMs ? "upstream" : "inferred"}, connection stays active)`
            );
          } else if (isMonthlyQuotaRefusal(provider, statusCode, message)) {
            // A used-up monthly quota comes back when the month turns: the account marking
            // after this answer holds it back until then (never "credits exhausted").
            console.warn(
              `[provider] Node ${errorConnectionId} monthly quota used up (${statusCode})`
            );
          } else {
            await updateProviderConnection(errorConnectionId, {
              testStatus: "credits_exhausted",
              lastErrorType: errorType,
              lastError: message,
              errorCode: statusCode,
            });
            console.warn(`[provider] Node ${errorConnectionId} exhausted quota (${statusCode})`);
          }
        } else if (errorType === PROVIDER_ERROR_TYPES.UNAUTHORIZED) {
          // Normal 401 (token/session auth issue): keep account active for refresh/re-auth.
          await updateProviderConnection(errorConnectionId, {
            lastErrorType: errorType,
            lastError: message,
            errorCode: statusCode,
          });
        } else if (errorType === PROVIDER_ERROR_TYPES.OAUTH_INVALID_TOKEN) {
          // OAuth 401 with invalid credentials - token refresh can recover
          await updateProviderConnection(errorConnectionId, {
            lastErrorType: errorType,
            lastError: message,
            errorCode: statusCode,
          });
          console.warn(
            `[provider] Node ${errorConnectionId} OAuth token invalid (${statusCode}) — token refresh available`
          );
        } else if (errorType === PROVIDER_ERROR_TYPES.PROJECT_ROUTE_ERROR) {
          // Cloud Code 403 with stale project: not a ban, keep account active.
          await updateProviderConnection(errorConnectionId, {
            lastErrorType: errorType,
            lastError: message,
            errorCode: statusCode,
          });
          console.warn(
            `[provider] Node ${errorConnectionId} project routing error (${statusCode}) — not banning`
          );
        } else if (errorType === PROVIDER_ERROR_TYPES.MODEL_NOT_FOUND) {
          // 404 — model/endpoint does not exist upstream. Lock the model so the
          // retry/backoff loop stops hammering the dead endpoint (which would
          // otherwise degenerate into a 429 rate-limit storm). Connection stays
          // active since only the specific model is unavailable.
          const notFoundCooldownMs = COOLDOWN_MS.notFound;
          noteMissingModel(provider, currentModel, message, notFoundCooldownMs);
          lockModel(
            provider,
            errorConnectionId,
            currentModel,
            "model_not_found",
            notFoundCooldownMs
          );
          console.warn(
            `[provider] Node ${errorConnectionId} model not found (${statusCode}) for ${currentModel} - locking model for ${Math.ceil(notFoundCooldownMs / 1000)}s (connection stays active)`
          );
        }
      } catch {
        // Best-effort state update; request flow should continue with fallback handling.
      }
    }

    appendRequestLog({
      model,
      provider,
      connectionId: errorConnectionId,
      status: `FAILED ${statusCode}`,
    }).catch(() => {});

    // A 401 from a Claude provider refuses the gateway's own account, not the client's key for
    // the gateway: the message says where to mend it (the status stays an authentication error).
    const errMsg =
      statusCode === 401 && isClaudeUpstreamProvider(provider)
        ? claudeAccountRefusedMessage(provider, message)
        : formatProviderError(new Error(message), provider, model, statusCode);
    console.log(`${COLORS.red}[ERROR] ${errMsg}${COLORS.reset}`);

    // Log Antigravity retry time if available
    if (retryAfterMs && provider === "antigravity") {
      const retrySeconds = Math.ceil(retryAfterMs / 1000);
      log?.debug?.("RETRY", `Antigravity quota reset in ${retrySeconds}s (${retryAfterMs}ms)`);
    }

    // Log error with full request body for debugging
    reqLogger.logError(new Error(message), finalBody || translatedBody);
    reqLogger.logProviderResponse(
      providerResponse.status,
      providerResponse.statusText,
      providerResponse.headers,
      upstreamErrorBody
    );

    // Update rate limiter from error response headers
    updateFromHeaders(provider, errorConnectionId, providerResponse.headers, statusCode, model);
    if (errorConnectionId && upstreamErrorBody !== null && upstreamErrorBody !== undefined) {
      updateFromResponseBody(provider, errorConnectionId, upstreamErrorBody, statusCode, model);
    }

    // ── T5: Intra-family model fallback ──────────────────────────────────────
    // Before returning a model-unavailable error upstream, try sibling models
    // from the same family. This keeps the request alive on the same account
    // instead of failing the entire combo.
    if (isModelUnavailableError(statusCode, message)) {
      const nextModel = familyFallbackOn ? getNextFamilyFallback(currentModel, triedModels) : null;
      if (nextModel) {
        triedModels.add(nextModel);
        currentModel = nextModel;
        translatedBody.model = nextModel;
        log?.info?.("MODEL_FALLBACK", `${model} unavailable (${statusCode}) → trying ${nextModel}`);
        // Re-execute with the fallback model
        try {
          const fallbackResult = await executeProviderRequest(nextModel, false);
          if (fallbackResult.response.ok) {
            providerResponse = fallbackResult.response;
            providerUrl = fallbackResult.url;
            providerHeaders = fallbackResult.headers;
            finalBody = providerRequestCapture.body(fallbackResult.transformedBody);
            reqLogger.logTargetRequest(providerUrl, providerHeaders, finalBody);
            updatePendingScope(pendingScope, {
              providerRequest: finalBody,
              providerUrl,
              stage: "provider_response_started",
            });
            // Continue processing with the fallback response — skip error return
            log?.info?.("MODEL_FALLBACK", `Serving ${nextModel} as fallback for ${model}`);
            answerFallbacks.push("family");
            answerFallbackAttempts++;
            answeringModelOverride = nextModel;
            // Jump to streaming/non-streaming handling below
            // We fall through by NOT returning here
          } else {
            // Fallback also failed — return original error
            persistAttemptLogs({
              status: statusCode,
              error: errMsg,
              providerRequest: finalBody || translatedBody,
              providerResponse: upstreamErrorBody,
              clientResponse: buildErrorBody(statusCode, errMsg),
              cacheSource: "upstream",
            });
            persistFailureUsage(statusCode, "model_unavailable");
            return createErrorResult(
              statusCode,
              errMsg,
              retryAfterMs,
              upstreamErrorCode,
              upstreamErrorType,
              upstreamErrorBody,
              {
                passthrough: sourceFormat === FORMATS.CLAUDE,
                upstreamHeaders: providerResponse.headers,
              }
            );
          }
        } catch {
          persistAttemptLogs({
            status: statusCode,
            error: errMsg,
            providerRequest: finalBody || translatedBody,
            providerResponse: upstreamErrorBody,
            clientResponse: buildErrorBody(statusCode, errMsg),
            cacheSource: "upstream",
          });
          persistFailureUsage(statusCode, "model_unavailable");
          return createErrorResult(
            statusCode,
            errMsg,
            retryAfterMs,
            upstreamErrorCode,
            upstreamErrorType,
            upstreamErrorBody,
            {
              passthrough: sourceFormat === FORMATS.CLAUDE,
              upstreamHeaders: providerResponse.headers,
            }
          );
        }
      } else {
        persistAttemptLogs({
          status: statusCode,
          error: errMsg,
          providerRequest: finalBody || translatedBody,
          providerResponse: upstreamErrorBody,
          clientResponse: buildErrorBody(statusCode, errMsg),
          cacheSource: "upstream",
        });
        persistFailureUsage(statusCode, "model_unavailable");
        return createErrorResult(
          statusCode,
          errMsg,
          retryAfterMs,
          upstreamErrorCode,
          upstreamErrorType,
          upstreamErrorBody,
          {
            passthrough: sourceFormat === FORMATS.CLAUDE,
            upstreamHeaders: providerResponse.headers,
          }
        );
      }
    } else if (isContextOverflowError(statusCode, message)) {
      const familyCandidates = getModelFamily(currentModel).filter(
        (m) => m !== currentModel && !triedModels.has(m)
      );
      const nextModel = familyFallbackOn
        ? (findLargerContextModel(currentModel, familyCandidates) ??
          getNextFamilyFallback(currentModel, triedModels))
        : null;
      if (nextModel) {
        triedModels.add(nextModel);
        currentModel = nextModel;
        translatedBody.model = nextModel;
        log?.info?.("CONTEXT_OVERFLOW_FALLBACK", `${model} context overflow → trying ${nextModel}`);
        try {
          const fallbackResult = await executeProviderRequest(nextModel, false);
          if (fallbackResult.response.ok) {
            providerResponse = fallbackResult.response;
            providerUrl = fallbackResult.url;
            providerHeaders = fallbackResult.headers;
            finalBody = providerRequestCapture.body(fallbackResult.transformedBody);
            reqLogger.logTargetRequest(providerUrl, providerHeaders, finalBody);
            updatePendingScope(pendingScope, {
              providerRequest: finalBody,
              providerUrl,
              stage: "provider_response_started",
            });
            log?.info?.(
              "CONTEXT_OVERFLOW_FALLBACK",
              `Serving ${nextModel} as fallback for ${model}`
            );
            answerFallbacks.push("context-overflow");
            answerFallbackAttempts++;
            answeringModelOverride = nextModel;
          } else {
            persistAttemptLogs({
              status: statusCode,
              error: errMsg,
              providerRequest: finalBody || translatedBody,
              providerResponse: upstreamErrorBody,
              clientResponse: buildErrorBody(statusCode, errMsg),
              cacheSource: "upstream",
            });
            persistFailureUsage(statusCode, "context_overflow");
            return createErrorResult(
              statusCode,
              errMsg,
              retryAfterMs,
              upstreamErrorCode,
              upstreamErrorType,
              upstreamErrorBody,
              {
                passthrough: sourceFormat === FORMATS.CLAUDE,
                upstreamHeaders: providerResponse.headers,
              }
            );
          }
        } catch {
          persistAttemptLogs({
            status: statusCode,
            error: errMsg,
            providerRequest: finalBody || translatedBody,
            providerResponse: upstreamErrorBody,
            clientResponse: buildErrorBody(statusCode, errMsg),
            cacheSource: "upstream",
          });
          persistFailureUsage(statusCode, "context_overflow");
          return createErrorResult(
            statusCode,
            errMsg,
            retryAfterMs,
            upstreamErrorCode,
            upstreamErrorType,
            upstreamErrorBody,
            {
              passthrough: sourceFormat === FORMATS.CLAUDE,
              upstreamHeaders: providerResponse.headers,
            }
          );
        }
      } else {
        persistAttemptLogs({
          status: statusCode,
          error: errMsg,
          providerRequest: finalBody || translatedBody,
          providerResponse: upstreamErrorBody,
          clientResponse: buildErrorBody(statusCode, errMsg),
          cacheSource: "upstream",
        });
        persistFailureUsage(statusCode, "context_overflow");
        return createErrorResult(
          statusCode,
          errMsg,
          retryAfterMs,
          upstreamErrorCode,
          upstreamErrorType,
          upstreamErrorBody,
          {
            passthrough: sourceFormat === FORMATS.CLAUDE,
            upstreamHeaders: providerResponse.headers,
          }
        );
      }
    } else {
      persistAttemptLogs({
        status: statusCode,
        error: errMsg,
        providerRequest: finalBody || translatedBody,
        providerResponse: upstreamErrorBody,
        clientResponse: buildErrorBody(statusCode, errMsg),
        cacheSource: "upstream",
      });
      persistFailureUsage(statusCode, `upstream_${statusCode}`);

      // Emergency budget fallback is orchestrated exclusively by the routing layer
      // (src/sse/handlers/chat.ts), which resolves credentials FOR the emergency
      // provider through account selection. The executor-level hop that used to
      // live here re-sent the FAILING provider's credentials to the emergency
      // provider's endpoint (e.g. the OpenAI API key to integrate.api.nvidia.com)
      // — a cross-provider credential leak that also never succeeded upstream.
      return createErrorResult(
        statusCode,
        errMsg,
        retryAfterMs,
        upstreamErrorCode,
        upstreamErrorType,
        upstreamErrorBody,
        { passthrough: sourceFormat === FORMATS.CLAUDE, upstreamHeaders: providerResponse.headers }
      );
    }
    // ── End T5 ───────────────────────────────────────────────────────────────
  }

  // Non-streaming response
  if (!stream) {
    const parsed = await parseNonStreamingResponseBody({
      providerResponse,
      upstreamStream,
      providerHeaders,
      finalBody,
      targetFormat,
      model,
      provider,
      log,
    });
    const normalizedProviderPayload = parsed.normalizedProviderPayload;
    const looksLikeSSE = parsed.looksLikeSSE;

    if (parsed.kind === "invalid_sse") {
      appendRequestLog({
        model,
        provider,
        connectionId,
        status: `FAILED ${HTTP_STATUS.BAD_GATEWAY}`,
      }).catch(() => {});
      const invalidSseMessage = parsed.message;
      persistAttemptLogs({
        status: HTTP_STATUS.BAD_GATEWAY,
        error: invalidSseMessage,
        providerRequest: finalBody || translatedBody,
        providerResponse: normalizedProviderPayload,
        clientResponse: buildErrorBody(HTTP_STATUS.BAD_GATEWAY, invalidSseMessage),
        cacheSource: "upstream",
      });
      persistFailureUsage(HTTP_STATUS.BAD_GATEWAY, "invalid_sse_payload");
      trackPendingRequest(model, provider, pendingConnId, false);
      return createErrorResult(HTTP_STATUS.BAD_GATEWAY, invalidSseMessage);
    }

    if (parsed.kind === "invalid_json") {
      appendRequestLog({
        model,
        provider,
        connectionId,
        status: `FAILED ${HTTP_STATUS.BAD_GATEWAY}`,
      }).catch(() => {});
      const detailedError = parsed.detailedError;
      const invalidJsonMessage = parsed.message;
      persistAttemptLogs({
        status: HTTP_STATUS.BAD_GATEWAY,
        error: detailedError,
        providerRequest: finalBody || translatedBody,
        providerResponse: normalizedProviderPayload,
        clientResponse: buildErrorBody(HTTP_STATUS.BAD_GATEWAY, invalidJsonMessage),
        cacheSource: "upstream",
      });
      persistFailureUsage(HTTP_STATUS.BAD_GATEWAY, "invalid_json_payload");
      trackPendingRequest(model, provider, connectionId, false);
      return createErrorResult(HTTP_STATUS.BAD_GATEWAY, invalidJsonMessage);
    }

    let responseBody = parsed.responseBody;
    let responsePayloadFormat = parsed.responsePayloadFormat;

    // ── ClinePass {success,data} envelope unwrap (before translation) ──────────
    // ClinePass wraps non-streaming JSON in a {success, data} envelope; errors
    // use {success:false, error}. Transient {success:false, error:"empty..."}
    // responses get one 2s retry before surfacing. CLINEPASS-GATED — untouched
    // for every other provider. Envelope errors route through createErrorResult
    // (→ buildErrorBody/sanitizeErrorMessage).
    if (provider === "clinepass") {
      let { body: unwrapped, error: envError } = unwrapClinepassEnvelope(responseBody, provider);
      if (envError && /empty/i.test(envError.message || "")) {
        log?.warn?.("RETRY", "clinepass returned empty content, retrying once after 2s");
        await new Promise((r) => setTimeout(r, 2000));
        try {
          const retryResult = await executeProviderRequest(effectiveModel, false);
          if (retryResult?.response?.ok) {
            const retryParsed = await parseNonStreamingResponseBody({
              providerResponse: retryResult.response,
              upstreamStream: undefined,
              providerHeaders: retryResult.headers,
              finalBody: retryResult.transformedBody,
              targetFormat,
              model,
              log,
            });
            if (retryParsed.kind !== "invalid_sse" && retryParsed.kind !== "invalid_json") {
              providerResponse = retryResult.response;
              providerUrl = retryResult.url;
              providerHeaders = retryResult.headers;
              finalBody = providerRequestCapture.body(retryResult.transformedBody);
              ({ body: unwrapped, error: envError } = unwrapClinepassEnvelope(
                retryParsed.responseBody,
                provider
              ));
            }
          }
        } catch (retryErr) {
          log?.warn?.(
            "RETRY",
            `clinepass retry failed: ${
              retryErr instanceof Error ? retryErr.message : String(retryErr)
            }`
          );
        }
      }
      if (envError) {
        appendRequestLog({
          model,
          provider,
          connectionId,
          status: `FAILED ${HTTP_STATUS.BAD_GATEWAY}`,
        }).catch(() => {});
        persistFailureUsage(HTTP_STATUS.BAD_GATEWAY, "clinepass_envelope_error");
        trackPendingRequest(model, provider, connectionId, false);
        return createErrorResult(HTTP_STATUS.BAD_GATEWAY, envError.message);
      }
      responseBody = unwrapped;
    }
    responseBody = unwrapClineNonStreamingEnvelope(provider, responseBody);

    // Check for empty content response (fake success) - trigger fallback
    if (isEmptyContentResponse(responseBody)) {
      appendRequestLog({
        model,
        provider,
        connectionId,
        status: `FAILED ${HTTP_STATUS.BAD_GATEWAY}`,
      }).catch(() => {});
      const emptyContentMessage = "Provider returned empty content";
      persistAttemptLogs({
        status: HTTP_STATUS.BAD_GATEWAY,
        error: emptyContentMessage,
        providerRequest: finalBody || translatedBody,
        providerResponse: normalizedProviderPayload,
        clientResponse: buildErrorBody(HTTP_STATUS.BAD_GATEWAY, emptyContentMessage),
        cacheSource: "upstream",
      });
      persistFailureUsage(HTTP_STATUS.BAD_GATEWAY, "empty_content");

      // Trigger non-recursive fallback for empty content
      const nextModel = familyFallbackOn ? getNextFamilyFallback(currentModel, triedModels) : null;
      if (nextModel) {
        triedModels.add(nextModel);
        currentModel = nextModel;
        translatedBody.model = nextModel;
        log?.info?.(
          "EMPTY_CONTENT_FALLBACK",
          `${model} returned empty content → trying ${nextModel}`
        );
        try {
          const fallbackResult = await executeProviderRequest(nextModel, false);
          if (fallbackResult.response.ok) {
            const fallbackRaw = await withBodyTimeout<string>(fallbackResult.response.text());
            try {
              responseBody = fallbackRaw ? JSON.parse(fallbackRaw) : {};
              providerUrl = fallbackResult.url;
              providerHeaders = fallbackResult.headers;
              finalBody = providerRequestCapture.body(fallbackResult.transformedBody);
              reqLogger.logTargetRequest(providerUrl, providerHeaders, finalBody);
              log?.info?.(
                "EMPTY_CONTENT_FALLBACK",
                `Serving ${nextModel} as fallback for ${model}`
              );
              answerFallbacks.push("empty-content");
              answerFallbackAttempts++;
              answeringModelOverride = nextModel;
              // Fall through — continue processing with the new responseBody
            } catch {
              trackPendingRequest(model, provider, connectionId, false);
              return createErrorResult(HTTP_STATUS.BAD_GATEWAY, emptyContentMessage);
            }
          } else {
            trackPendingRequest(model, provider, connectionId, false);
            return createErrorResult(HTTP_STATUS.BAD_GATEWAY, emptyContentMessage);
          }
        } catch {
          trackPendingRequest(model, provider, connectionId, false);
          return createErrorResult(HTTP_STATUS.BAD_GATEWAY, emptyContentMessage);
        }
      } else {
        trackPendingRequest(model, provider, connectionId, false);
        return createErrorResult(HTTP_STATUS.BAD_GATEWAY, emptyContentMessage);
      }
    }

    const responseToolNameMap = mergeResponseToolNameMap(
      toolNameMap,
      (finalBody as Record<string, unknown> | null | undefined) ?? null
    );

    // Kiro's answer to the Claude translator is an Anthropic Message already (kiro-to-claude.ts).
    const kiroClaudeAnswer =
      targetFormat === FORMATS.KIRO && responsePayloadFormat === FORMATS.CLAUDE;
    if (sourceFormat === FORMATS.CLAUDE && (targetFormat === FORMATS.CLAUDE || kiroClaudeAnswer)) {
      responseBody = restoreClaudePassthroughToolNames(responseBody, responseToolNameMap);
    }
    // Kiro's answer in OpenAI form (an OpenAI-format client, or a Claude client with the direct
    // path off): a tool name shortened for Kiro goes back as the client sent it, before any
    // translation to the client's format.
    if (targetFormat === FORMATS.KIRO && !kiroClaudeAnswer) {
      responseBody = kiroOpenAIBodyWithOriginalToolNames(responseBody, responseToolNameMap);
    }
    reqLogger.logProviderResponse(
      providerResponse.status,
      providerResponse.statusText,
      providerResponse.headers,
      looksLikeSSE
        ? {
            _streamed: true,
            _format: "sse-json",
            summary: responseBody,
          }
        : responseBody
    );
    effectiveServiceTier = resolveReportedServiceTier(responseBody) ?? effectiveServiceTier;

    // Notify success - caller can clear error status if needed
    if (onRequestSuccess) {
      await onRequestSuccess();
    }
    const successConnectionId = getCurrentConnectionId();
    await maybeSyncClaudeExtraUsageState({
      provider,
      connectionId: successConnectionId,
      providerSpecificData: credentials?.providerSpecificData,
      log,
    });

    // Log usage for non-streaming responses (a Kiro Message's usage as Kiro counts it: the
    // prompt with its cached part, kiroLoggedUsage).
    const usage = extractUsageFromResponse(
      kiroClaudeAnswer ? kiroLoggedUsage(responseBody) : responseBody,
      provider
    );
    if (usage && typeof usage === "object") {
      attachCompressionUsageReceiptAfterAnalytics(usage as Record<string, unknown>, "provider");
      // Track Gemini token consumption for TPM rate-limit pre-check
      if (provider === "gemini") {
        const promptTokens =
          typeof (usage as Record<string, unknown>).prompt_tokens === "number"
            ? ((usage as Record<string, unknown>).prompt_tokens as number)
            : 0;
        if (promptTokens > 0) incrementTokenUsage(model, promptTokens);
      }
    }

    // Context Editing telemetry: when the delegated server-side clear actually ran,
    // record the provider's cleared-token receipt under engine "context-editing" so
    // it surfaces in compression analytics. Best-effort, Claude-only, non-streaming.
    recordContextEditingTelemetryHook({
      contextEditingEnabled,
      provider,
      responseBody,
      skillRequestId,
      log,
    });
    appendRequestLog({
      model,
      provider,
      connectionId: successConnectionId,
      tokens: usage,
      status: "200 OK",
    }).catch(() => {});

    // Save structured call log with full payloads
    const cacheUsageLogMeta = buildCacheUsageLogMeta(usage);
    recordNonStreamingUsageStats(usage, {
      traceEnabled,
      provider,
      connectionId: successConnectionId,
      model,
      startTime,
      apiKeyInfo,
      effectiveServiceTier,
      isCombo,
      comboStrategy,
      endpoint: endpointPath,
      requestId: traceId,
    });

    // Translate response to client's expected format (usually OpenAI)
    // Pass toolNameMap so Claude OAuth proxy_ prefix is stripped in tool_use blocks
    const responseWasTranslated = needsTranslation(responsePayloadFormat, clientResponseFormat);
    let translatedResponse = responseWasTranslated
      ? translateNonStreamingResponse(
          responseBody,
          responsePayloadFormat,
          clientResponseFormat,
          responseToolNameMap,
          // The request's tool schemas, read from the same body as the streamed path: JSON
          // arguments sent as a string are decoded, null "omit" values and the synthetic Gemini
          // `reason` are dropped, and tool names get the spelling the request declared.
          extractToolSchemaMap(finalBody || body),
          scopeGeminiThoughtSignatureNamespace(connectionId, model)
        )
      : responseBody;

    // Strip markdown code blocks if provider format is Claude
    if (sourceFormat === "claude" && !stream) {
      if (typeof translatedResponse?.choices?.[0]?.message?.content === "string") {
        translatedResponse.choices[0].message.content = stripMarkdownCodeFence(
          translatedResponse.choices[0].message.content
        ) as string;
      }
    }

    // Normalize finish_reason to 'tool_calls' if tool calls are present
    if (translatedResponse?.choices) {
      for (const choice of translatedResponse.choices) {
        if (
          choice.message?.tool_calls &&
          choice.message.tool_calls.length > 0 &&
          choice.finish_reason !== "tool_calls"
        ) {
          choice.finish_reason = "tool_calls";
        }
      }
    }

    // Reasoning Replay Cache: Capture reasoning_content from non-streaming responses
    // with tool_calls so it can be replayed on subsequent turns (DeepSeek V4, Kimi K2, etc.)
    try {
      const firstChoice = translatedResponse?.choices?.[0];
      const msg = firstChoice?.message;
      cacheReasoningFromAssistantMessage(msg, provider, model, {
        scope: reasoningCacheScope,
        historyMessages: plainTurnReasoningHistory(msg, provider, model, () =>
          reasoningWriteHistory(translatedBody, reasoningReplayHistory)
        ),
      });
    } catch {
      // Cache capture is non-critical — never block the response
    }
    // Sanitize response for OpenAI SDK compatibility
    // Strips non-standard fields (x_groq, usage_breakdown, service_tier, etc.)
    // Extracts <think> and <thinking> tags into reasoning_content
    // Source format determines output shape. If we are outputting OpenAI shape or pseudo-OpenAI shape, sanitize.
    if (clientResponseFormat === FORMATS.OPENAI_RESPONSES) {
      translatedResponse = sanitizeResponsesApiResponse(translatedResponse);
      const responseOutput = translatedResponse?.output;
      // A custom tool (Codex's apply_patch, a forced custom tool_choice) went to a Chat upstream
      // as a function: turn its call back into a `custom_tool_call`, as the streamed path does.
      // Before the identity step, because customToolNames holds wire names.
      if (responseWasTranslated) restoreCustomToolCallItems(responseOutput, customToolNames);
      // Responses-API non-stream path: restore `{namespace, name}` on every
      // `function_call` / `custom_tool_call` item that was flattened from a namespace
      // sub-tool on the request side (round-trip closure).
      if (Array.isArray(responseOutput)) {
        for (const item of responseOutput) {
          if (item?.type !== "function_call" && item?.type !== "custom_tool_call") continue;
          const identity = resolveRequestToolIdentity(requestToolIdentityMap, item.name);
          if (identity) {
            item.namespace = identity.namespace;
            item.name = identity.name;
          }
          // Codex reads a collaboration call's arguments as plaintext only with this marker.
          // A native Responses upstream's own value is never replaced.
          if (
            responseWasTranslated &&
            item.type === "function_call" &&
            item.encrypted_function_args === undefined
          ) {
            Object.assign(item, plaintextCollaborationFields(item.namespace, item.name));
          }
        }
      }
    } else if (clientResponseFormat === FORMATS.OPENAI) {
      // Opt-in `x-trouteai-strip-reasoning` header
      // unconditionally drops `reasoning_content` from the final non-streaming
      // JSON for clients (e.g. Firecrawl AI SDK) whose JSON parsers break on
      // that non-standard field. Reasoning replay cache is captured above this
      // sanitize step, so the cache feature is unaffected.
      const stripReasoning = isStripReasoningRequested(clientRawRequest?.headers ?? null);
      translatedResponse = sanitizeOpenAIResponse(translatedResponse, {
        stripReasoning,
        parseTextualReasoningTags: shouldParseTextualReasoningTags(provider, model),
      });
    }

    // Keep the client-visible metering fields real everywhere except Claude-Code-compatible
    // providers, where Claude Code's own context accounting relies on the buffered number — see
    // clientUsageBuffer.ts module docstring.
    applyClientUsageBuffer(translatedResponse, body, clientResponseFormat, {
      preserveContextBudgetInVisibleUsage: isClaudeCodeCompatible,
      keepUpstreamUsageFields:
        targetFormat === FORMATS.CLAUDE && clientResponseFormat === FORMATS.CLAUDE,
    });

    const builtinToolNames = [webSearchFallbackPlan.toolName, webFetchFallbackPlan.toolName].filter(
      (name): name is string => Boolean(name)
    );
    if (builtinToolNames.length > 0) {
      const skillSessionId = pipelineSessionId;

      translatedResponse = await handleToolCallExecution(
        translatedResponse,
        getSkillsModelIdForFormat(sourceFormat),
        {
          apiKeyId: toolOwnerId || "local",
          sessionId: skillSessionId,
          requestId: skillRequestId,
          builtinToolNames,
          provider,
          model: effectiveModel,
        }
      );
    }

    const guardrailContext = buildPostCallGuardrailContext({
      apiKeyInfo,
      body,
      clientRawRequest,
      log,
      model,
      provider,
      responsePayloadFormat,
      clientResponseFormat,
    });
    const postCallGuardrails = await guardrailRegistry.runPostCallHooks(
      translatedResponse,
      guardrailContext
    );
    translatedResponse = postCallGuardrails.response;

    const responseUsage =
      (usage && typeof usage === "object" ? usage : null) ||
      (translatedResponse?.usage && typeof translatedResponse.usage === "object"
        ? translatedResponse.usage
        : null);
    const estimatedCost = responseUsage
      ? await calculateCost(provider, model, responseUsage, { serviceTier: effectiveServiceTier })
      : 0;

    if (postCallGuardrails.blocked) {
      const guardrailMessage = postCallGuardrails.message || "Response blocked by guardrail";
      persistAttemptLogs({
        status: HTTP_STATUS.BAD_REQUEST,
        tokens: usage,
        responseBody,
        providerRequest: finalBody || translatedBody,
        providerResponse: looksLikeSSE
          ? {
              _streamed: true,
              _format: "sse-json",
              summary: responseBody,
            }
          : responseBody,
        clientResponse: buildErrorBody(HTTP_STATUS.BAD_REQUEST, guardrailMessage),
        claudeCacheMeta: claudePromptCacheLogMeta,
        claudeCacheUsageMeta: cacheUsageLogMeta,
        cacheSource: "upstream",
      });
      if (apiKeyInfo?.id && estimatedCost > 0) {
        recordCost(apiKeyInfo.id, estimatedCost);
      }
      log?.warn?.(
        "GUARDRAIL",
        `Response blocked by ${postCallGuardrails.guardrail || "guardrail"}: ${guardrailMessage}`
      );
      finalizePendingScope(pendingScope, {
        providerResponse: responseBody,
        clientResponse: translatedResponse,
      });
      return createErrorResult(HTTP_STATUS.BAD_REQUEST, guardrailMessage);
    }

    // Validate the *translated* response actually carries client-usable output.
    // isEmptyContentResponse (above) runs on the raw responseBody before translation;
    // this check runs after translation + sanitization + tool-call execution to catch
    // cases where a provider returns a structurally valid raw body that translates into
    // choices:[] or output:[] with no usable content (Responses API shape included).
    const malformedTranslatedReason = detectMalformedNonStream(translatedResponse);
    if (malformedTranslatedReason) {
      const totalLatency = Date.now() - startTime;
      const rawBytes = (() => {
        try {
          return JSON.stringify(responseBody || {}).length;
        } catch {
          return -1;
        }
      })();
      reportMalformed200({
        mode: "nonstream",
        provider,
        model,
        connectionId,
        reason: malformedTranslatedReason,
        recvBytes: rawBytes,
        recvLines: -1,
        emitted: -1,
        events: {},
        ttftMs: totalLatency,
        elapsedMs: totalLatency,
      });
      appendRequestLog({
        model,
        provider,
        connectionId,
        status: `FAILED ${HTTP_STATUS.BAD_GATEWAY}`,
      }).catch(() => {});
      const malformed = describeMalformedNonStream(translatedResponse, malformedTranslatedReason);
      const malformedMessage = `[${provider}/${model}] ${malformed.message}`;
      const malformedClientBody = buildErrorBody(HTTP_STATUS.BAD_GATEWAY, malformedMessage);
      malformedClientBody.error.code = malformed.code;
      malformedClientBody.error.type = malformed.type;
      persistAttemptLogs({
        status: HTTP_STATUS.BAD_GATEWAY,
        tokens: usage,
        responseBody,
        providerRequest: finalBody || translatedBody,
        providerResponse: looksLikeSSE
          ? { _streamed: true, _format: "sse-json", summary: responseBody }
          : responseBody,
        clientResponse: malformedClientBody,
        claudeCacheMeta: claudePromptCacheLogMeta,
        claudeCacheUsageMeta: cacheUsageLogMeta,
        cacheSource: "upstream",
      });
      persistFailureUsage(HTTP_STATUS.BAD_GATEWAY, "malformed_translated_response");
      trackPendingRequest(model, provider, pendingConnId, false);
      return createErrorResult(
        HTTP_STATUS.BAD_GATEWAY,
        malformedMessage,
        null,
        malformed.code,
        malformed.type
      );
    }

    // ── Phase 9.1: Cache store (non-streaming, temp=0) ──
    storeSemanticCacheResponse({
      enabled: semanticCacheEnabled,
      body,
      cacheParams: semanticCacheParamsKey,
      headers: clientRawRequest?.headers,
      translatedResponse,
      model,
      apiKeyId: apiKeyInfo?.id ?? undefined,
      usage,
      // A later hit reports what this answer really cost as the saved amount.
      originalCostUsd: estimatedCost,
      log,
    });

    // ── Phase 9.2: Save for idempotency ──
    // Reuse the key resolved by checkIdempotencyCache() above (single derivation per
    // request). The replay window is the one set in Settings.
    await saveIdempotencyWithConfiguredWindow(idempotencyKey, translatedResponse, 200);
    reqLogger.logConvertedResponse(translatedResponse);
    persistAttemptLogs({
      status: 200,
      tokens: usage,
      responseBody,
      providerRequest: finalBody || translatedBody,
      providerResponse: looksLikeSSE
        ? {
            _streamed: true,
            _format: "sse-json",
            summary: responseBody,
          }
        : responseBody,
      clientResponse: translatedResponse,
      claudeCacheMeta: claudePromptCacheLogMeta,
      claudeCacheUsageMeta: cacheUsageLogMeta,
      cacheSource: "upstream",
    });
    if (apiKeyInfo?.id && estimatedCost > 0) {
      recordCost(apiKeyInfo.id, estimatedCost);
    }

    // === Quota Share POST-hook — fire-and-forget, fail-open ===
    await scheduleQuotaShareConsumption({
      apiKeyId: apiKeyInfo?.id,
      connectionId: credentials?.connectionId,
      provider,
      model,
      usage,
      estimatedCost,
      log,
    });
    // === /Quota Share POST-hook ===

    finalizePendingScope(pendingScope, {
      providerResponse: responseBody,
      clientResponse: translatedResponse,
    });
    // Exception: Kiro's refusal fallback (Opus 5.5 refused, Opus 4.8 answered). The answer
    // names the model that wrote it, as the Messages API does (the streaming path already does).
    const respondedModel = (responseBody as { model?: unknown } | null)?.model;
    const answeredByFallback =
      provider === "kiro" &&
      typeof respondedModel === "string" &&
      respondedModel !== model &&
      respondedModel === kiroRefusalFallbackModel(String(model || ""))
        ? respondedModel
        : "";
    if (answeredByFallback) {
      answerFallbacks.push("refusal");
      answerFallbackAttempts++;
    }
    const answeringModel = answeredByFallback || answeringModelOverride || model;
    const responseHeaders = {
      // the account's plan usage, as the provider sent it (streamed answers forward it too)
      ...planUsageHeaders(providerResponse?.headers, 200),
      // whether the upstream said anything about its prompt cache (the figures are null when not)
      [CACHE_HEADER]: cacheHeaderValue(responseUsage),
      ...buildNonStreamingResponseHeaders({
        provider,
        model: answeringModel,
        requestedModel: clientModel,
        fallback: answerFallbacks.join(", "),
        fallbackAttempts: answerFallbackAttempts,
        startTime,
        responseUsage,
        estimatedCost,
        requestId: skillRequestId,
        compressionResponseMeta,
        comboStrategy,
      }),
    };
    // Align response body `model` with the `X-TRouteAI-Model` header
    // (both must be the resolved backend model). Some upstreams (notably legacy
    // /v1/completions text-completion path) return a body `model` field that
    // differs from the resolved backend id we advertised in the header, leaving
    // strict clients unable to reconcile the two. Rewrite body.model to `model`
    // FIRST, then let the model-name echo (on by default) override it.
    if (typeof model === "string" && model) echoModelInObject(translatedResponse, answeringModel);
    // Echo the requested alias/combo name in the non-streaming response model.
    if (echoModel) echoModelInObject(translatedResponse, echoModel);

    // ── Plugin onResponse hook (fire-and-forget) ──
    // The streaming branch below already calls this; the non-streaming
    // (stream:false) branch returned without it, so onResponse never fired for
    // non-streaming requests at all.
    await runPluginOnResponseHook({
      requestId: traceId,
      body,
      model,
      provider,
      apiKeyInfo,
      response: { status: 200, data: translatedResponse },
    });

    return {
      success: true,
      response: buildNonStreamingJsonResponse(translatedResponse, responseHeaders),
    };
  }

  // Streaming response
  // Some "reasoning" openai-compatible upstreams ignore a stream:true
  // request and return a complete application/json chat-completion body instead
  // of an SSE stream. The readiness check below only recognizes SSE `data:`
  // frames, so that body produced a spurious STREAM_EARLY_EOF / HTTP 502 even
  // though it carried valid content/reasoning_content. Detect a JSON (non-SSE)
  // upstream body and synthesize an equivalent OpenAI SSE stream so the
  // streaming pipeline (and the client) get a valid stream.
  providerResponse = await maybeConvertJsonBodyToSse(providerResponse, { log, provider, model });
  // Kiro's refusal fallback is decided before the stream starts; the executor names the model
  // that answers in an internal header (x-trouteai-* headers are never forwarded).
  const kiroAnsweringModel =
    provider === "kiro" ? providerResponse.headers?.get?.("x-trouteai-answering-model") || "" : "";
  const kiroRefused =
    !!kiroAnsweringModel && kiroAnsweringModel === kiroRefusalFallbackModel(String(model || ""));
  if (kiroRefused) {
    answerFallbacks.push("refusal");
    answerFallbackAttempts++;
  }
  const streamingHeaderModel = kiroRefused ? kiroAnsweringModel : answeringModelOverride || model;
  const streamReadinessPolicy = resolveStreamReadinessTimeout({
    baseTimeoutMs: STREAM_READINESS_TIMEOUT_MS,
    provider,
    model,
    body: (finalBody || translatedBody) as Record<string, unknown> | null | undefined,
    maxTimeoutMs: agentGoalPolicy.detected
      ? Math.max(STREAM_READINESS_MAX_TIMEOUT_MS, agentGoalPolicy.readinessMaxTimeoutMs)
      : STREAM_READINESS_MAX_TIMEOUT_MS,
  });
  if (streamReadinessPolicy.timeoutMs !== streamReadinessPolicy.baseTimeoutMs) {
    log?.debug?.(
      "STREAM",
      `adaptive readiness timeout=${streamReadinessPolicy.timeoutMs}ms base=${streamReadinessPolicy.baseTimeoutMs}ms reason=${streamReadinessPolicy.reasons.join(",")}`
    );
  }

  const streamReadiness = await ensureStreamReadiness(providerResponse, {
    timeoutMs: streamReadinessPolicy.timeoutMs,
    provider,
    model,
    log,
  });
  if (streamReadiness.ok === false) {
    const { response: failureResponse, reason } = streamReadiness;
    const failure = {
      status: failureResponse.status,
      message: reason,
      code: streamReadiness.code,
      type: streamReadiness.type,
    };
    trackPendingRequest(model, provider, connectionId, false);
    appendRequestLog({
      model,
      provider,
      connectionId,
      status: `FAILED ${failureResponse.status}`,
    }).catch(() => {});
    persistAttemptLogs({
      status: failureResponse.status,
      error: reason,
      providerRequest: finalBody || translatedBody,
      clientResponse: buildErrorBody(failureResponse.status, reason),
      claudeCacheMeta: claudePromptCacheLogMeta,
      cacheSource: "upstream",
    });
    persistFailureUsage(failureResponse.status, streamReadiness.code);
    // Do NOT call onStreamFailure — a stream stall is an upstream issue,
    // not an account/quota failure. Marking the account unavailable here
    // would lock out legitimate accounts when the upstream hangs.
    return {
      success: false,
      status: failureResponse.status,
      error: reason,
      errorType: streamReadiness.type,
      errorCode: streamReadiness.code,
      response: failureResponse,
    };
  }
  providerResponse = streamReadiness.response;

  // Notify success - caller can clear error status if needed
  if (onRequestSuccess) {
    await onRequestSuccess();
  }

  const responseHeaders = assembleStreamingResponseHeaders({
    providerHeaders: providerResponse.headers,
    provider,
    model: streamingHeaderModel,
    requestedModel: clientModel,
    fallback: answerFallbacks.join(", "),
    fallbackAttempts: answerFallbackAttempts,
    pendingRequestId,
    compressionResponseMeta,
    comboStrategy,
  });
  // The usage comes last in a stream: its final event carries the cache figures, null if unreported.
  responseHeaders[CACHE_HEADER] = cacheHeaderValue(null, true);

  // The end-of-stream metadata names the same facts as the headers (they cannot reach a client
  // whose 200 the early keep-alive already sent), read at the end of the stream.
  const streamRoutingFacts = () => {
    const facts = currentAnswerFallback();
    return {
      requestedModel: typeof clientModel === "string" ? clientModel : null,
      model: streamingHeaderModel,
      fallback: facts.fallback,
      fallbackAttempts: facts.attempts,
    };
  };

  // Create transform stream with logger for streaming response
  let transformStream;
  const responseToolNameMap = mergeResponseToolNameMap(
    toolNameMap,
    (finalBody as Record<string, unknown> | null | undefined) ?? null
  );

  let streamCompletionRecorded = false;
  let streamFailureCompletionRecorded = false;

  // Callback to save call log when stream completes (include responseBody when provided by stream)
  const onStreamComplete = ({
    status: streamStatus,
    usage: streamUsage,
    responseBody: streamResponseBody,
    providerPayload,
    clientPayload,
    error: streamError,
    errorCode: streamErrorCode,
    ttft,
    firstOutputAt,
  }) => {
    const normalizedStreamStatus = streamStatus || 200;
    if (streamCompletionRecorded) return;
    streamCompletionRecorded = true;
    if (normalizedStreamStatus !== 200) {
      if (streamFailureCompletionRecorded) return;
      streamFailureCompletionRecorded = true;
    }
    const cacheUsageLogMeta = buildCacheUsageLogMeta(streamUsage);
    const streamConnectionId = getCurrentConnectionId();

    if (normalizedStreamStatus === 200) {
      void maybeSyncClaudeExtraUsageState({
        provider,
        connectionId: streamConnectionId,
        providerSpecificData: credentials?.providerSpecificData,
        log,
      });
    }

    // Reasoning Replay Cache: Capture reasoning_content from streaming responses
    // with tool_calls so it can be replayed on subsequent turns (DeepSeek V4, Kimi K2, etc.)
    if (normalizedStreamStatus === 200 && streamResponseBody) {
      try {
        const body = streamResponseBody as Record<string, unknown>;
        const choices = body.choices as { message?: Record<string, unknown> }[] | undefined;
        const msg = choices?.[0]?.message;
        cacheReasoningFromAssistantMessage(msg, provider, model, {
          scope: reasoningCacheScope,
          historyMessages: plainTurnReasoningHistory(msg, provider, model, () =>
            reasoningWriteHistory(translatedBody, reasoningReplayHistory)
          ),
        });
      } catch {
        // Cache capture is non-critical — never block the stream
      }
    }
    effectiveServiceTier = resolveReportedServiceTier(streamResponseBody) ?? effectiveServiceTier;

    // Context Editing telemetry (streaming): the reconstructed stream body now carries
    // context_management.applied_edits from the final message_delta snapshot. Mirror the
    // non-streaming hook so streaming context-clear savings also surface under engine
    // "context-editing" in compression analytics. Best-effort, Claude-only.
    if (normalizedStreamStatus === 200) {
      recordContextEditingTelemetryHook({
        contextEditingEnabled,
        provider,
        responseBody: streamResponseBody,
        skillRequestId,
        log,
      });
    }

    streamFailure.finalizeStreamRequestLog({
      pendingRequestId,
      model,
      provider,
      connectionId: streamConnectionId,
      providerResponse: providerPayload ?? streamResponseBody ?? undefined,
      clientResponse: clientPayload ?? streamResponseBody ?? undefined,
      status: normalizedStreamStatus,
      error: streamError,
      errorCode: streamErrorCode,
    });

    // Track cache token metrics for streaming responses
    if (streamUsage && typeof streamUsage === "object") {
      attachCompressionUsageReceiptAfterAnalytics(streamUsage as Record<string, unknown>, "stream");
      // Track Gemini token consumption for TPM rate-limit pre-check
      if (provider === "gemini") {
        const promptTokens =
          typeof (streamUsage as Record<string, unknown>).prompt_tokens === "number"
            ? ((streamUsage as Record<string, unknown>).prompt_tokens as number)
            : 0;
        if (promptTokens > 0) incrementTokenUsage(model, promptTokens);
      }
    }
    recordStreamingUsageStats(streamUsage, {
      provider,
      model,
      streamStatus: normalizedStreamStatus,
      startTime,
      ttft,
      firstOutputAt,
      streamErrorCode,
      connectionId: streamConnectionId,
      apiKeyInfo,
      effectiveServiceTier,
      isCombo,
      comboStrategy,
      endpoint: endpointPath,
      requestId: traceId,
    });

    persistAttemptLogs({
      status: normalizedStreamStatus,
      error: streamError || undefined,
      tokens: streamUsage || {},
      responseBody: streamResponseBody ?? undefined,
      providerRequest: finalBody || translatedBody,
      providerResponse: providerPayload,
      clientResponse: clientPayload ?? streamResponseBody ?? undefined,
      claudeCacheMeta: claudePromptCacheLogMeta,
      claudeCacheUsageMeta: cacheUsageLogMeta,
      cacheSource: "upstream",
    });

    recordStreamingCost({
      apiKeyId: apiKeyInfo?.id,
      provider,
      model,
      streamUsage,
      serviceTier: effectiveServiceTier,
      calculateCost,
      recordCost,
    });

    // === Quota Share POST-hook streaming — fire-and-forget, fail-open ===
    // Resolve the real per-request cost (calculateCost) so USD-unit pools accrue
    // on streaming traffic too; this previously recorded usd:0 hardcoded, which
    // meant DeepSeek-style `usd/monthly` shared pools never blocked on streams.
    scheduleStreamingQuotaShareConsumption({
      apiKeyId: apiKeyInfo?.id,
      connectionId: credentials?.connectionId,
      provider,
      model,
      streamUsage,
      streamStatus: normalizedStreamStatus,
      serviceTier: effectiveServiceTier,
      calculateCost,
      log,
    });
    // === /Quota Share POST-hook streaming ===

    // Semantic cache: store assembled streaming response for future cache hits
    storeStreamingSemanticCacheResponse({
      enabled: semanticCacheEnabled,
      streamStatus,
      streamResponseBody,
      body,
      cacheParams: semanticCacheParamsKey,
      headers: clientRawRequest?.headers,
      model,
      apiKeyId: apiKeyInfo?.id ?? undefined,
      streamUsage,
      // A caller's PII transform rewrote the client's copy, so the assembled body is unmasked.
      // Otherwise the store decides with the same flag the streaming pipeline reads.
      maskingActive: typeof createPiiTransform === "function" ? true : undefined,
      log,
    });
  };

  const streamFailureFinalizers = streamFailure.createStreamFailureFinalizers({
    isFailureCompletionRecorded: () => streamFailureCompletionRecorded,
    isStreamCompletionRecorded: () => streamCompletionRecorded,
    onStreamComplete,
    persistFailureUsage,
    onStreamFailure,
  });
  const handleStreamFailure = streamFailureFinalizers.handleStreamFailure;
  onPipelineStreamError = streamFailureFinalizers.onPipelineStreamError;
  onClientDisconnectFinalize = (event) =>
    handleStreamFailure({
      status: 499,
      message: `Client disconnected: ${event.reason}`,
      code: "client_disconnected",
      type: "client_disconnected",
    });

  // For providers using Responses API format, translate stream back to openai (Chat Completions) format
  // UNLESS client is Droid CLI which expects openai-responses format back
  const needsResponsesTranslation =
    targetFormat === FORMATS.OPENAI_RESPONSES &&
    clientResponseFormat === FORMATS.OPENAI &&
    !isResponsesEndpoint &&
    !isDroidCLI;
  const streamStateBody = finalBody || body;

  if (needsResponsesTranslation) {
    // Provider returns openai-responses, translate to openai (Chat Completions) that clients expect
    log?.debug?.("STREAM", `Responses translation mode: openai-responses → openai`);
    transformStream = createSSETransformStreamWithLogger(
      "openai-responses",
      "openai",
      provider,
      reqLogger,
      responseToolNameMap,
      model,
      connectionId,
      streamStateBody,
      onStreamComplete,
      apiKeyInfo,
      handleStreamFailure,
      copilotCompatibleReasoning,
      // openai-responses → openai translation still wants the namespace identity
      // map for #7936-style round-trip closure when the client also speaks
      // Responses (Codex CLI).
      requestToolIdentityMap,
      // the slots before the routing facts keep their defaults, as before
      undefined,
      undefined,
      streamRoutingFacts
    );
  } else if (needsTranslation(targetFormat, clientResponseFormat)) {
    // Standard translation for other providers
    log?.debug?.("STREAM", `Translation mode: ${targetFormat} → ${clientResponseFormat}`);
    transformStream = createSSETransformStreamWithLogger(
      targetFormat,
      clientResponseFormat,
      provider,
      reqLogger,
      responseToolNameMap,
      model,
      connectionId,
      streamStateBody,
      onStreamComplete,
      apiKeyInfo,
      handleStreamFailure,
      copilotCompatibleReasoning,
      // Suppress the `</think>` close marker for clients that render it verbatim
      // (e.g. OpenCode by UA; any client via `x-trouteai-thinking-marker: off`);
      // preserved for Claude Code / Cursor and unknown clients by default.
      // Responses API clients always suppress it (structured reasoning
      // items make the marker meaningless); otherwise the header wins over the
      // UA allowlist.
      resolveSuppressThinkClose({
        userAgent: streamUserAgent,
        thinkingMarkerHeader,
        clientResponseFormat,
      }),
      customToolNames,
      requestToolIdentityMap,
      streamRoutingFacts
    );
  } else {
    log?.debug?.("STREAM", `Standard passthrough mode`);
    transformStream = createPassthroughStreamWithLogger(
      provider,
      reqLogger,
      responseToolNameMap,
      model,
      connectionId,
      streamStateBody,
      onStreamComplete,
      apiKeyInfo,
      handleStreamFailure,
      clientResponseFormat,
      requestToolIdentityMap,
      streamRoutingFacts
    );
  }

  const finalStream = assembleStreamingPipeline({
    providerResponse,
    transformStream,
    streamController,
    createPiiTransform,
    clientRawRequestHeaders: clientRawRequest?.headers,
    clientResponseFormat,
    echoModel,
    responseHeaders,
  });

  // ── Plugin onResponse hook (fire-and-forget) ──
  await runPluginOnResponseHook({
    requestId: traceId,
    body,
    model,
    provider,
    apiKeyInfo,
    response: { status: 200, streamed: true },
  });

  return {
    success: true,
    response: new Response(finalStream, {
      headers: responseHeaders,
    }),
  };
}

export function isTokenExpiringSoon(expiresAt, bufferMs = 5 * 60 * 1000) {
  if (!expiresAt) return false;
  const expiresAtMs = new Date(expiresAt).getTime();
  return expiresAtMs - Date.now() < bufferMs;
}

/** The catalog's output-token limit of one model of a provider (ids with dots match dashes). */
function catalogMaxOutputTokens(provider: string, modelId: string): number | undefined {
  const wanted = modelId.replace(/\[1m\]$/i, "").replace(/\./g, "-");
  const found = (getRegistryEntry(provider)?.models ?? []).find(
    (m) => m.id.replace(/\./g, "-") === wanted
  ) as { maxOutputTokens?: unknown } | undefined;
  return typeof found?.maxOutputTokens === "number" && found.maxOutputTokens > 0
    ? found.maxOutputTokens
    : undefined;
}

/**
 * The transcript a reasoning-replay write is keyed on: the OpenAI-shaped messages sent upstream,
 * or for a Responses target (whose body has `input`) the pivot transcript translateRequest
 * reported. Either way the next request's replay pass reads the same messages back.
 */
function reasoningWriteHistory(
  translatedBody: unknown,
  replayHistory: unknown[] | null
): unknown[] {
  const messages = (translatedBody as { messages?: unknown } | null | undefined)?.messages;
  if (Array.isArray(messages)) return messages;
  return Array.isArray(replayHistory) ? replayHistory : [];
}
