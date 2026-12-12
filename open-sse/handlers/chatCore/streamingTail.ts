import {
  acceptModelAvailabilityResponse,
  inheritModelAvailabilityEvidence,
} from "../../services/modelAvailabilityEvidence.ts";
import { inheritEmptyTurnPolicy } from "../../utils/emptyTurnPolicy.ts";
import { getCodexClientSessionId } from "../../config/codexIdentity.ts";
import { getSourcedTokenLimit } from "../../services/contextManager.ts";
import { modelAfterFamilyFallback } from "../../services/modelFamilyFallbackPolicy.ts";
import {
  noteCodexTurnStateProvenance,
  readCodexTurnStateHeader,
} from "../../config/codexTurnState.ts";
import {
  STREAM_ACTIVE_TIMEOUT_OVERRIDE_MS,
  STREAM_DISCONNECT_GRACE_PERIOD_MS,
  STREAM_READINESS_MAX_TIMEOUT_MS,
  STREAM_READINESS_TIMEOUT_MS,
  STREAM_RECOVERY,
} from "../../config/constants.ts";
import { incrementTokenUsage } from "../../services/geminiRateLimitTracker.ts";
import { requestTtftMs, streamEmittedOutput } from "../../utils/streamTiming.ts";
import { readStreamPartialUsage } from "../../utils/streamPartialUsage.ts";
import { clearPostOutputFailureStreak } from "../../services/accountFallback/postOutputFailureStreak.ts";
import { FORMATS } from "../../translator/formats.ts";
import { needsTranslation } from "../../translator/index.ts";
import { runEmptyTurnRetryLoop } from "./emptyTurnRetryLoop.ts";
import { requestFollowsToolCalls } from "../../utils/emptyTurnRetry.ts";
import { buildErrorBody } from "../../utils/error.ts";
import { CACHE_HEADER, cacheHeaderValue } from "../../utils/cacheReport.ts";
import {
  KIRO_REFUSED_BEFORE_CONTENT_HEADER,
  kiroRefusalFallbackModel,
} from "../../executors/kiro.ts";
import {
  createPassthroughStreamWithLogger,
  createSSETransformStreamWithLogger,
} from "../../utils/stream.ts";
import * as streamFailure from "../../utils/streamFailureFinalization.ts";
import { isCustomJsonProviderData } from "../../utils/customJson.ts";
import { ensureStreamReadiness } from "../../utils/streamReadiness.ts";
import { resolveStreamReadinessTimeout } from "../../utils/streamReadinessPolicy.ts";
import { maybeFallbackAfterReadiness } from "./streamReadinessFallback.ts";
import { captureStreamReasoningForReplay } from "./streamReasoningCapture.ts";
import { resolveStreamStateBody } from "./streamStateBody.ts";
import { isUnpricedMeteredCost, meteredBudgetCost } from "@/lib/usage/meteredBudgetPolicy";
import { resolveSuppressThinkClose } from "../../utils/thinkCloseMarker.ts";
import { claudeThinkingIntent } from "../../utils/thinkingBudget.ts";
import { buildCacheUsageLogMeta } from "./cacheUsageMeta.ts";
import { recordContextEditingTelemetryHook } from "./contextEditingTelemetry.ts";
import {
  emitFamilyFallbackFailureEvent,
  resolveFamilyFallbackBillingModel,
} from "./familyFallbackBilling.ts";
import { convertJsonBodyWithinCap } from "./jsonBodyToSse.ts";
import { mergeResponseToolNameMap } from "./passthroughToolNames.ts";
import { runPluginOnResponseHook, runPluginOnStreamCompleteHook } from "./pluginOnResponse.ts";
import { wrapReadableStreamWithFinalize } from "./streamFinalize.ts";
import { buildStreamLedgerDetails, recordStreamingCost } from "./streamingCost.ts";
import {
  assembleStreamingPipeline,
  isStreamMaskingActive,
  resolvePiiGate,
} from "./streamingPipeline.ts";
import { scheduleStreamingQuotaShareConsumption } from "./streamingQuotaShare.ts";
import { assembleStreamingResponseHeaders } from "./streamingResponseHeaders.ts";
import { storeStreamingSemanticCacheResponse } from "./streamingSemanticCacheStore.ts";
import { recordFinalInputCalibration } from "./contextEstimation.ts";
import { emitStreamingRoutingEvent } from "./streamingRoutingEvent.ts";
import { recordStreamingUsageStats } from "./streamingUsageStats.ts";
import { resolveSessionTurn } from "./agentContext.ts";
import { maybeSyncClaudeExtraUsageState } from "./telemetryHelpers.ts";
import {
  getExecutorTimeoutMs,
  resolveConnectionTimeoutMs,
  resolveTargetStreamActiveTimeoutMs,
} from "./upstreamTimeouts.ts";
import { recordCost, recordUnpricedBudgetUsage } from "@/domain/costRules";
import { calculateCost, calculateCostDetailed } from "@/lib/usage/costCalculator";
import { appendRequestLog, trackPendingRequest } from "@/lib/usageDb";
import { isRegisteredFeatureFlagEnabled } from "../../utils/registeredFeatureFlag.ts";
import { isEmptyStreamSiblingRecoveryEnabled } from "../../services/streamRecovery.ts";
import { getProviderCredentials } from "@/sse/services/auth";
import { resolveCredentialGate } from "@/lib/streamingCredentialTransform";
import {
  runWithCodexResponseFence,
  inheritCodexResponseFence,
} from "../../services/codexAccount/fences.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- deps bag mirrors the barrel closure
type Loose = any;

export type StreamingTailDeps = Record<string, Loose>;

/**
 * The request logger syncs captured stream chunks onto the pending entry only past a
 * byte threshold or on flush. Flush before the entry moves to completed
 * details, otherwise a short stream's capture never reaches them.
 */
function flushPendingStreamCapture(reqLogger: unknown): void {
  try {
    (reqLogger as { getPipelinePayloads?: () => unknown } | null)?.getPipelinePayloads?.();
  } catch {
    // Capture is best-effort; finalization must still release the pending attempt.
  }
}

export async function runStreamingTail(deps: StreamingTailDeps) {
  const {
    agentGoalPolicy,
    apiKeyInfo,
    attachCompressionUsageReceiptAfterAnalytics,
    body,
    bodyForCacheWrite,
    semanticCacheParamsKey,
    calibrationEstimatedInputTokens,
    claudePromptCacheLogMeta,
    clientRawRequest,
    clientResponseFormat,
    comboStrategy,
    compressionResponseMeta,
    connectionId,
    contextEditingEnabled,
    copilotCompatibleReasoning,
    correlationId,
    createPiiTransform,
    credentials,
    currentModel,
    customToolNames,
    echoModel,
    effectiveModel,
    agentContext,
    endpointPath,
    executeProviderRequest,
    executor,
    fallbackAttempts,
    geminiPromptCacheMode,
    getCurrentConnectionId,
    forcedConnectionId,
    isCombo,
    isDroidCLI,
    isScopedGeminiCacheTarget,
    isResponsesEndpoint,
    log,
    managedLease,
    model,
    modelInfo,
    onRequestSuccess,
    onStreamFailure: unfencedStreamFailure,
    pendingConnId,
    pendingRequestId,
    pendingRequestOwner,
    persistAttemptLogs,
    persistFailureUsage,
    pipelineSessionId,
    provider,
    providerHeaders,
    providerRequestCapture,
    providerUrl,
    reasoningCacheScope,
    reasoningReplayHistory,
    releaseTurnExecution,
    reqLogger,
    requestToolIdentityMap,
    resolveReportedServiceTier,
    semanticCacheEnabled,
    skillRequestId,
    startTime,
    stream,
    streamController,
    streamUserAgent,
    targetFormat,
    thinkingMarkerHeader,
    tokensCompressed,
    toolNameMap,
    traceId,
    translatedBody,
    piiTokensMinted,
    noteAnswerFallback,
    answerRouting,
    currentAnswerFallback,
  } = deps;
  let providerResponse, finalBody, effectiveServiceTier;
  providerResponse = deps.providerResponse;
  finalBody = deps.finalBody;
  effectiveServiceTier = deps.effectiveServiceTier;
  let onPipelineStreamError = null;
  // Set once the per-request masking gates resolve, before any stream bytes flow. Starts true so a
  // completion that somehow lands earlier is never cached unmasked.
  let streamMaskingActive = true;
  let onClientDisconnectFinalize = null;
  let turnExecutionHandedOffToStream = false;

  // Streaming response
  // some "reasoning" openai-compatible upstreams ignore a stream:true
  // request and return a complete application/json chat-completion body instead
  // of an SSE stream. The readiness check below only recognizes SSE `data:`
  // frames, so that body produced a spurious STREAM_EARLY_EOF / HTTP 502 even
  // though it carried valid content/reasoning_content. Detect a JSON (non-SSE)
  // upstream body and synthesize an equivalent OpenAI SSE stream so the
  // streaming pipeline (and the client) get a valid stream.
  const jsonConversion = await convertJsonBodyWithinCap(providerResponse, { log, provider, model });
  providerResponse = inheritModelAvailabilityEvidence(
    providerResponse,
    inheritCodexResponseFence(providerResponse, jsonConversion.response)
  );
  // Kiro's refusal fallback is decided before the stream starts; the executor names the model
  // that answers in an internal header (x-trouteai-* headers are never forwarded).
  const kiroAnsweringModel =
    provider === "kiro" ? providerResponse.headers?.get?.("x-trouteai-answering-model") || "" : "";
  const kiroRefused =
    !!kiroAnsweringModel && kiroAnsweringModel === kiroRefusalFallbackModel(String(model || ""));
  if (kiroRefused) noteAnswerFallback?.("refusal", kiroAnsweringModel);
  const streamReadinessPolicy = resolveStreamReadinessTimeout({
    baseTimeoutMs: STREAM_READINESS_TIMEOUT_MS,
    provider,
    model,
    body: (finalBody || translatedBody) as Record<string, unknown> | null | undefined,
    sourceBody: body as Record<string, unknown> | null | undefined,
    maxTimeoutMs: agentGoalPolicy.detected
      ? Math.max(STREAM_READINESS_MAX_TIMEOUT_MS, agentGoalPolicy.readinessMaxTimeoutMs)
      : STREAM_READINESS_MAX_TIMEOUT_MS,
    cascadeTimeoutMs: getExecutorTimeoutMs(
      executor,
      provider,
      model,
      resolveConnectionTimeoutMs(credentials?.providerSpecificData)
    ),
  });
  if (streamReadinessPolicy.timeoutMs !== streamReadinessPolicy.baseTimeoutMs) {
    log?.debug?.(
      "STREAM",
      `adaptive readiness timeout=${streamReadinessPolicy.timeoutMs}ms base=${streamReadinessPolicy.baseTimeoutMs}ms reason=${streamReadinessPolicy.reasons.join(",")}`
    );
  }

  let upstreamHttpSelection = deps.upstreamHttpSelection ?? null;
  let streamReadiness =
    jsonConversion.overCap ??
    (await ensureStreamReadiness(providerResponse, {
      timeoutMs: streamReadinessPolicy.timeoutMs,
      maxTimeoutMs: streamReadinessPolicy.maxTimeoutMs,
      provider,
      model,
      log,
      signal: streamController.signal,
      // opt-in: briefly probe Claude/Codex streams for usable output after the first
      // lifecycle event so an empty turn can be retried on a sibling connection.
      contentProbeMs:
        (provider === "claude" || provider === "codex") && isEmptyStreamSiblingRecoveryEnabled()
          ? 1000
          : undefined,
    }));
  // A stall is an upstream issue, not an account fault — the executor loop
  // already ended at headers, so this bounded retry is the only recovery left.
  const fallback = await maybeFallbackAfterReadiness({
    upstreamHttpSelection,
    streamReadiness,
    clientAborted: streamController.signal.aborted,
    failedConnectionId: getCurrentConnectionId(),
    failedBody: providerResponse,
    currentModel,
    streamReadinessPolicy,
    provider,
    model,
    log,
    reqLogger,
    providerUrl,
    providerHeaders,
    finalBody,
    translatedBody,
    executeProviderRequest,
    providerRequestCapture,
  });
  streamReadiness = fallback.readiness;
  providerResponse = fallback.providerResponse;
  finalBody = fallback.finalBody;
  upstreamHttpSelection = fallback.upstreamHttpSelection ?? null;
  if (streamReadiness.ok === false) {
    const { response: failureResponse, reason } = streamReadiness;
    const { classificationReason, upstreamDiagnostic } = streamReadiness;
    const billingModel = resolveFamilyFallbackBillingModel(
      model,
      modelAfterFamilyFallback(model, currentModel, effectiveModel, finalBody)
    );
    if (pendingConnId) {
      trackPendingRequest(
        model,
        provider,
        pendingConnId,
        false,
        undefined,
        pendingRequestOwner ?? pendingRequestId
      );
    } else {
      streamController.clearPendingRequest();
    }
    appendRequestLog({
      model: billingModel,
      provider,
      connectionId,
      status: `FAILED ${failureResponse.status}`,
    }).catch(() => {});
    persistAttemptLogs({
      servedModel: billingModel,
      upstreamHttpSelection,
      status: failureResponse.status,
      error: reason,
      providerRequest: finalBody || translatedBody,
      clientResponse: buildErrorBody(
        failureResponse.status,
        classificationReason,
        upstreamDiagnostic ? { error: { message: upstreamDiagnostic } } : undefined
      ),
      claudeCacheMeta: claudePromptCacheLogMeta,
      cacheSource: "upstream",
    });
    persistFailureUsage(failureResponse.status, streamReadiness.code, undefined, billingModel);
    emitFamilyFallbackFailureEvent(model, {
      requestId: traceId || pendingRequestId || "unknown",
      provider,
      model: billingModel,
      strategy: isCombo ? (comboStrategy ?? "combo") : "direct",
      latencyMs: Date.now() - startTime,
      status: failureResponse.status,
      connectionId: getCurrentConnectionId(),
      apiKeyId: apiKeyInfo?.id,
    });
    // Do NOT call onStreamFailure — a stream stall is an upstream issue,
    // not an account/quota failure. Marking the account unavailable here
    // would lock out legitimate accounts when the upstream hangs.
    return {
      result: {
        success: false,
        status: failureResponse.status,
        error: reason,
        classificationError: classificationReason,
        errorType: streamReadiness.type,
        errorCode: streamReadiness.code,
        response: failureResponse,
      },
      carry: { onPipelineStreamError, onClientDisconnectFinalize, turnExecutionHandedOffToStream },
    };
  }
  providerResponse = inheritModelAvailabilityEvidence(
    providerResponse,
    inheritCodexResponseFence(providerResponse, streamReadiness.response)
  );

  // Flush-empty retry (opt-in `FLUSH_EMPTY_RETRY_ENABLED`, default off): when the
  // upstream turn carries no usable content (reasoning-only 200, or a
  // zero-valuable-chunk turn that the empty-stream guard would turn into a 502),
  // issue bounded retries through the normal credential path BEFORE anything is
  // exposed to the client — in particular before `onRequestSuccess` below.
  // Empty turns are stochastic upstream misses, not account faults, so no
  // cooldown and no forced exclusion: the round-robin picker may rotate
  // fingerprint slots opportunistically, a single slot simply replays the same
  // account. Budget: `STREAM_RECOVERY.EMPTY_TURN_RETRY_MAX` retries, then fall
  // back to the current behavior. Flag off = byte-for-byte unchanged. Bounded
  // reader (abandon past the cap, never a full `text()` read); the original
  // reconstructed response is piped, only the bounded copy is classified.
  // armed for EVERY path, not only translated ones. The condition this
  // loop recovers from is detected by the empty-stream guard on every path
  // (`rejectEmptyChoicesStream` lives in the shared SSE transform), so a direct
  // openai→openai turn — the shape most degenerate turns arrive in — was
  // exactly the case the loop never saw. The judge stays conservative: a turn
  // it cannot summarize passes through unchanged.
  // Known TTFT cost when armed: a small valid turn under the cap is fully
  // buffered before the first client byte (flag off by default, so the
  // streaming path is untouched unless opted in).
  if (stream && providerResponse.ok && providerResponse.body) {
    let flushEmptyRetryArmed = false;
    try {
      // post-tool continuations arm the retry by default — an empty
      // continuation silently breaks an agentic loop, and the probe cost only
      // lands on turns that already carry submitted tool results.
      // A custom JSON business call may already have taken effect: an empty reply is final.
      flushEmptyRetryArmed =
        (isRegisteredFeatureFlagEnabled("FLUSH_EMPTY_RETRY_ENABLED") ||
          requestFollowsToolCalls(body)) &&
        !isCustomJsonProviderData(credentials?.providerSpecificData);
    } catch {
      flushEmptyRetryArmed = false;
    }
    if (flushEmptyRetryArmed) {
      const retried = await runEmptyTurnRetryLoop({
        upstreamHttpSelection,
        providerResponse,
        credentials,
        provider,
        currentModel,
        model,
        targetFormat,
        clientResponseFormat,
        isAborted: () => clientRawRequest?.signal?.aborted === true,
        timeoutMs: streamReadinessPolicy.timeoutMs,
        maxTimeoutMs: streamReadinessPolicy.maxTimeoutMs,
        maxRetries: STREAM_RECOVERY.EMPTY_TURN_RETRY_MAX,
        translatedBody,
        finalBody,
        providerUrl,
        providerHeaders,
        correlationId,
        traceId,
        log,
        getProviderCredentials,
        routing: { leased: Boolean(managedLease), forcedConnectionId, apiKey: apiKeyInfo },
        executeProviderRequest,
        logTargetRequest: (url, headers, body) => reqLogger.logTargetRequest(url, headers, body),
        captureBody: (body) => providerRequestCapture.body(body),
      });
      providerResponse = retried.providerResponse;
      if (retried.adopted) {
        finalBody = retried.finalBody;
        upstreamHttpSelection = retried.upstreamHttpSelection ?? null;
      }
    }
  }

  acceptModelAvailabilityResponse(providerResponse);
  // Notify success - caller can clear error status if needed
  // Freeze the final upstream response's owner before constructing asynchronous callbacks.
  const failureResponseOwner = providerResponse;
  const onStreamFailure = unfencedStreamFailure
    ? (...args: unknown[]) =>
        runWithCodexResponseFence(failureResponseOwner, () => unfencedStreamFailure(...args))
    : undefined;
  // A refusal before any content (the executor's internal header) is not a success of the
  // account: it must not clear the account's error or its request-rejected streak.
  const refusedBeforeContent =
    providerResponse.headers?.get?.(KIRO_REFUSED_BEFORE_CONTENT_HEADER) === "1";
  if (onRequestSuccess && !refusedBeforeContent) {
    await runWithCodexResponseFence(failureResponseOwner, () => onRequestSuccess(), true);
  }

  const responseModel = modelAfterFamilyFallback(model, currentModel, effectiveModel, finalBody);
  const billingModel = resolveFamilyFallbackBillingModel(model, responseModel);
  const billServedModel = billingModel !== model;
  const routing = answerRouting?.() ?? null;
  const streamingHeaderModel = routing?.answeringModel || responseModel;
  const responseHeaders = assembleStreamingResponseHeaders({
    providerHeaders: providerResponse.headers,
    provider,
    model: streamingHeaderModel,
    contextWindow: getSourcedTokenLimit(provider, currentModel),
    requestedModel: routing?.requestedModel ?? null,
    fallback: routing?.fallback ?? null,
    pendingRequestId,
    compressionResponseMeta,
    comboStrategy,
    fallbackAttempts:
      (routing?.fallbackAttempts ?? 0) +
      (typeof fallbackAttempts === "number" ? fallbackAttempts : 0),
    isCombo, // foreign-account quota-header strip (only meaningful when true)
    requestedConnectionId: forcedConnectionId || null,
    selectedConnectionId: credentials?.connectionId ?? null,
    apiKeyInfo, // per-key upstream anthropic-ratelimit-* header policy
  });

  // The streaming headers (turn-state included, when present) are committed to
  // the client from here on — record which connection minted the blob so a
  // later cross-account echo can be stripped (Codex failover guard). The
  // in-place failover update means `credentials` is the winning account.
  if (provider === "codex" && readCodexTurnStateHeader(providerResponse.headers)) {
    noteCodexTurnStateProvenance(
      getCodexClientSessionId(clientRawRequest?.headers),
      credentials?.connectionId
    );
  }

  // The usage comes last in a stream: its final event carries the cache figures, null if unreported.
  responseHeaders[CACHE_HEADER] = cacheHeaderValue(null, true);

  // The end-of-stream metadata names the same facts as the headers (they cannot reach a client
  // whose 200 the early keep-alive already sent), read at the end of the stream.
  const streamRoutingFacts = () => {
    const facts = currentAnswerFallback?.() ?? { fallback: "", attempts: 0 };
    return {
      requestedModel: routing?.requestedModel ?? null,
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
  let streamTimingOriginOffsetMs: number | null = null; // startTime → StreamTiming start
  const onStreamComplete = ({
    status: streamStatus,
    usage: streamUsage,
    responseBody: streamResponseBody,
    callLogResponseBody,
    providerPayload,
    clientPayload,
    reasoningMeta: streamReasoningMeta,
    error: streamError,
    errorCode: streamErrorCode,
    firstOutputMs,
    itlMs: streamItlMs,
    generationMs,
    maxOutputGapMs,
    interrupted: _streamInterrupted,
    cacheEvidence: streamCacheEvidence,
    partialUsage: streamPartialUsage,
  }) => {
    const ttft = requestTtftMs(streamTimingOriginOffsetMs, firstOutputMs);
    const normalizedStreamStatus = streamStatus || 200;
    const billableStreamUsage = streamUsage ?? (billServedModel ? streamPartialUsage : null);
    if (streamCompletionRecorded) return;
    streamCompletionRecorded = true;
    if (normalizedStreamStatus !== 200) {
      if (streamFailureCompletionRecorded) return;
      streamFailureCompletionRecorded = true;
    }
    let cacheUsageLogMeta: ReturnType<typeof buildCacheUsageLogMeta>;
    let streamConnectionId = pendingConnId ?? connectionId;
    try {
      cacheUsageLogMeta = buildCacheUsageLogMeta(
        streamUsage,
        isScopedGeminiCacheTarget
          ? {
              mode: geminiPromptCacheMode,
              evidence: streamCacheEvidence,
              compressionTokens: tokensCompressed || undefined,
              timing: { ttftMs: ttft, itlMs: streamItlMs },
            }
          : undefined
      );
      streamConnectionId = getCurrentConnectionId();

      if (normalizedStreamStatus === 200) {
        clearPostOutputFailureStreak(provider, streamConnectionId, modelInfo.model);
        void maybeSyncClaudeExtraUsageState({
          provider,
          connectionId: streamConnectionId,
          providerSpecificData: credentials?.providerSpecificData,
          log,
        });
      }

      if (normalizedStreamStatus === 200 && streamResponseBody) {
        captureStreamReasoningForReplay({
          streamResponseBody,
          clientResponseFormat,
          responseToolNameMap,
          providerRequestBody: finalBody || translatedBody || body,
          translatedBody,
          reasoningReplayHistory,
          provider,
          model,
          reasoningCacheScope,
        });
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
    } finally {
      // Keep the completion guard when bookkeeping fails, but release this exact
      // pending attempt before the stream's callback boundary catches the error.
      // Model-only admissions share the controller's disconnect/error cleanup guard.
      if (!pendingConnId) streamController.clearPendingRequest();
      flushPendingStreamCapture(reqLogger);
      streamFailure.finalizeStreamRequestLog({
        pendingRequestId: pendingRequestOwner ?? pendingRequestId,
        model,
        provider,
        connectionId: streamConnectionId,
        providerResponse: providerPayload ?? streamResponseBody ?? undefined,
        clientResponse: clientPayload ?? streamResponseBody ?? undefined,
        status: normalizedStreamStatus,
        error: streamError,
        errorCode: streamErrorCode,
      });
    }

    // Track cache token metrics for streaming responses
    if (streamUsage && typeof streamUsage === "object") {
      attachCompressionUsageReceiptAfterAnalytics(streamUsage as Record<string, unknown>, "stream");
      // Track Gemini token consumption for TPM rate-limit pre-check
      if (provider === "gemini") {
        const promptTokens =
          typeof (streamUsage as Record<string, unknown>).prompt_tokens === "number"
            ? ((streamUsage as Record<string, unknown>).prompt_tokens as number)
            : 0;
        if (promptTokens > 0) incrementTokenUsage(billingModel, promptTokens);
      }
    }
    recordFinalInputCalibration(
      body,
      provider,
      effectiveModel,
      calibrationEstimatedInputTokens,
      streamUsage
    );
    recordStreamingUsageStats(streamUsage, {
      provider,
      model: billingModel,
      billFailedModelUsage: billServedModel,
      streamStatus: normalizedStreamStatus,
      startTime,
      ttft,
      streamErrorCode,
      connectionId: streamConnectionId,
      apiKeyInfo,
      effectiveServiceTier,
      isCombo,
      comboStrategy,
      endpoint: endpointPath,
      requestId: traceId,
      agentContext,
      sessionTurn: resolveSessionTurn({
        clientRawRequest,
        body,
        responses: [clientPayload?.summary, streamResponseBody],
        streamStatus: normalizedStreamStatus,
        agentContext,
        apiKeyInfo,
      }),
      partialUsage: streamPartialUsage,
      emittedOutput: streamEmittedOutput(transformStream),
    });

    // Routing event (feedback foundation) — fire-and-forget, cheap, never blocks
    // the stream. Feeds the quality tracker + optional OTel exporter.
    // Cost is resolved asynchronously (pricing DB lookup) and the event is emitted only
    // after it lands, so OTel spans carry gen_ai.usage.cost.
    emitStreamingRoutingEvent({
      requestId: traceId || pendingRequestId || "unknown",
      provider,
      model: billingModel,
      isCombo,
      comboStrategy,
      startTime,
      ttft,
      streamItlMs,
      streamUsage: billableStreamUsage,
      normalizedStreamStatus,
      streamErrorCode,
      streamResponseBody,
      connectionId: streamConnectionId ?? credentials?.connectionId ?? null,
      apiKeyId: apiKeyInfo?.id ?? null,
      serviceTier: effectiveServiceTier,
      calculateCost,
    });

    persistAttemptLogs({
      servedModel: billingModel,
      upstreamHttpSelection,
      status: normalizedStreamStatus,
      error: streamError || undefined,
      // A stream that ended early (499 / mid-stream failure) has no `usage`, but its call log
      // still shows the tokens already generated (estimates are flagged via `estimated`).
      tokens: streamUsage || streamPartialUsage || {},
      responseBody: callLogResponseBody ?? streamResponseBody,
      providerRequest: finalBody || translatedBody,
      providerResponse: providerPayload,
      clientResponse: clientPayload ?? streamResponseBody ?? undefined,
      claudeCacheMeta: claudePromptCacheLogMeta,
      claudeCacheUsageMeta: cacheUsageLogMeta,
      geminiPromptCache: cacheUsageLogMeta?.geminiPromptCache,
      cacheSource: "upstream",
      ttft,
      generationMs,
      maxOutputGapMs,
      reasoningMeta: streamReasoningMeta ?? null,
    });

    recordStreamingCost({
      apiKeyId: apiKeyInfo?.id,
      provider,
      model: billingModel,
      streamUsage: billableStreamUsage,
      serviceTier: effectiveServiceTier,
      calculateCost: calculateCostDetailed,
      // Only the budget-consumable share may draw down the allowance.
      recordCost: (apiKeyId, cost, details) => {
        const budgetCost = meteredBudgetCost(provider, cost);
        if (budgetCost > 0) recordCost(apiKeyId, budgetCost, details);
      },
      // A metered model with no price must not pass the dollar budget as $0.
      recordUnpricedCost: (apiKeyId, cost) => {
        if (isUnpricedMeteredCost(provider, cost)) {
          recordUnpricedBudgetUsage(apiKeyId, { provider, model: billingModel });
        }
      },
      ledger: buildStreamLedgerDetails(effectiveServiceTier, normalizedStreamStatus < 400, traceId),
    });

    // === Quota Share POST-hook streaming (B/F7) — fire-and-forget, fail-open ===
    // Resolve the real per-request cost (calculateCost) so USD-unit pools accrue
    // on streaming traffic too; this previously recorded usd:0 hardcoded, which
    // meant DeepSeek-style `usd/monthly` shared pools never blocked on streams.
    scheduleStreamingQuotaShareConsumption({
      apiKeyId: apiKeyInfo?.id,
      connectionId: credentials?.connectionId,
      provider,
      model: billingModel,
      streamUsage: billableStreamUsage,
      streamStatus: normalizedStreamStatus,
      billFailedUsage: billServedModel && Boolean(billableStreamUsage),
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
      body: bodyForCacheWrite,
      cacheParams: semanticCacheParamsKey,
      headers: clientRawRequest?.headers,
      model,
      provider,
      apiKeyId: apiKeyInfo?.id ?? undefined,
      streamUsage,
      log,
      piiTokensMinted,
      maskingActive: streamMaskingActive,
    });

    // Plugin onStreamComplete hook — fire-and-forget, fail-open
    // Pass traceId as requestId so plugins can correlate the stream-completion event
    // with the originating request (the same id used for onRequest/onResponse).
    runPluginOnStreamCompleteHook({
      status: normalizedStreamStatus,
      usage: streamUsage as Record<string, unknown> | undefined,
      ttft,
      model,
      provider,
      errorCode: streamErrorCode,
      startTime,
      requestId: traceId,
    });
  };

  const streamFailureFinalizers = streamFailure.createStreamFailureFinalizers({
    isFailureCompletionRecorded: () => streamFailureCompletionRecorded,
    isStreamCompletionRecorded: () => streamCompletionRecorded,
    onStreamComplete,
    persistFailureUsage: (status, errorCode, usage) =>
      persistFailureUsage(status, errorCode, usage, billingModel),
    onStreamFailure,
    hasEmittedOutput: () => streamEmittedOutput(transformStream),
    readPartialUsage: () => readStreamPartialUsage(transformStream),
  });
  const handleStreamFailure = streamFailureFinalizers.handleStreamFailure;
  onPipelineStreamError = streamFailureFinalizers.onPipelineStreamError;
  // gives a genuine, race-delayed completion a chance to land (see
  // createClientDisconnectGraceHandler's doc comment) before persisting a false
  // 499/0-tokens for a request that actually delivered its full response.
  onClientDisconnectFinalize = streamFailure.createClientDisconnectGraceHandler({
    isStreamCompletionRecorded: () => streamCompletionRecorded,
    gracePeriodMs: STREAM_DISCONNECT_GRACE_PERIOD_MS,
    finalize: (event) =>
      handleStreamFailure({
        status: 499,
        message: `Client disconnected: ${event.reason}`,
        code: "client_disconnected",
        type: "client_disconnected",
      }),
  });

  // The pipeline can fail before the awaited response hooks return to chatCore.
  deps.registerStreamFinalizers?.(onPipelineStreamError, onClientDisconnectFinalize);

  // For providers using Responses API format, translate stream back to openai (Chat Completions) format
  // UNLESS client is Droid CLI which expects openai-responses format back
  const needsResponsesTranslation =
    targetFormat === FORMATS.OPENAI_RESPONSES &&
    clientResponseFormat === FORMATS.OPENAI &&
    !isResponsesEndpoint &&
    !isDroidCLI;
  // Response arguments belong to the client's schema, before provider cloaking.
  const streamStateBody = resolveStreamStateBody(clientResponseFormat, body, finalBody);

  // Client's thinking intent (Anthropic Messages shape), the same on both paths
  // (claudeThinkingIntent): `{type:"enabled"}` or `{type:"adaptive"}` (what Claude Code
  // sends) relays upstream reasoning_content as thinking blocks, and so does an omitted
  // `thinking` field; only `{type:"disabled"}` keeps it out. Counting `adaptive` as on
  // matters: dropping its reasoning broke tool-call turns (the model then wrote DSML
  // tool-call markers as plain text and the turn ended `stop`).
  const requestedThinking = claudeThinkingIntent((body ?? {}) as Record<string, unknown>);

  // The executor requests usage for accounting. The flag suppresses unrequested usage-only chunks
  // for Chat clients whose parsers expect choices[0].
  const dropUnrequestedUsageChunk =
    clientResponseFormat === FORMATS.OPENAI &&
    isRegisteredFeatureFlagEnabled("OPENAI_CHAT_STREAM_DROP_UNREQUESTED_USAGE_CHUNK_ENABLED") &&
    (body as { stream_options?: { include_usage?: unknown } } | null | undefined)?.stream_options
      ?.include_usage !== true;

  streamTimingOriginOffsetMs = Date.now() - startTime;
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
      false,
      requestedThinking,
      customToolNames,
      // openai-responses → openai translation still wants the namespace identity
      // map round-trip closure when the client also speaks
      // Responses (Codex CLI).
      requestToolIdentityMap,
      null,
      undefined,
      pendingRequestOwner ?? pendingRequestId,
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
      requestedThinking,
      customToolNames,
      requestToolIdentityMap,
      // The CLIENT's declared tools[]: an Anthropic-format client gets its own
      // tool-name casing back from any provider (OpenCode `read`, Claude Code `Read`).
      (body as Record<string, unknown> | null | undefined)?.tools ?? null,
      undefined,
      pendingRequestOwner ?? pendingRequestId,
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
      (body as Record<string, unknown> | null | undefined)?.tools ?? null,
      pendingRequestOwner ?? pendingRequestId,
      dropUnrequestedUsageChunk,
      streamRoutingFacts
    );
  }

  // Per-request credential gate: same flag and opt-out name as the
  // non-streaming post-call guardrail. Only data keys chatCore.ts already
  // passes (apiKeyInfo, body, clientRawRequest) are read here; the readers
  // default to the production modules inside resolveCredentialGate, and unit
  // tests inject fakes by calling that helper directly.
  const credentialGate = await resolveCredentialGate({
    apiKeyInfo: deps.apiKeyInfo,
    body: deps.body,
    headers: deps.clientRawRequest?.headers,
  });
  // Per-request PII opt-out: same names as the non-streaming guardrail.
  // Only data keys chatCore.ts already passes (apiKeyInfo, body,
  // clientRawRequest) are read here; the reader defaults to the production
  // module inside resolvePiiGate, and unit tests inject fakes by calling
  // that helper directly.
  const piiGate = await resolvePiiGate({
    apiKeyInfo: deps.apiKeyInfo,
    body: deps.body,
    headers: deps.clientRawRequest?.headers,
  });
  streamMaskingActive = isStreamMaskingActive({
    createPiiTransform,
    credentialRedactionEnabled: credentialGate.credentialRedactionEnabled,
    credentialDisabledGuardrails: credentialGate.credentialDisabledGuardrails,
    piiDisabledGuardrails: piiGate.piiDisabledGuardrails,
  });
  const finalStream = assembleStreamingPipeline({
    providerResponse,
    transformStream,
    streamController,
    createPiiTransform,
    clientRawRequestHeaders: clientRawRequest?.headers,
    clientResponseFormat,
    echoModel: echoModel || (currentModel !== effectiveModel ? responseModel : null),
    responseHeaders,
    credentialRedactionEnabled: credentialGate.credentialRedactionEnabled,
    credentialDisabledGuardrails: credentialGate.credentialDisabledGuardrails,
    piiDisabledGuardrails: piiGate.piiDisabledGuardrails,
    // Same adaptive budget the pre-handoff readiness gate above just used —
    // reasoning models that legitimately take a while to say anything keep
    // that same patience for their first REAL content, not just their first
    // lifecycle frame. See pipeWithDisconnect's own doc comment.
    contentStallTimeoutMs: streamReadinessPolicy.timeoutMs,
    // The same target the readiness gate priced above. With STREAM_ACTIVE_TIMEOUT_MS
    // unset, a budget it declared (connection, then model, then provider) can raise
    // the default cap; an operator's positive value is a hard cap; 0 disables it.
    activeTimeoutMs: resolveTargetStreamActiveTimeoutMs(
      STREAM_ACTIVE_TIMEOUT_OVERRIDE_MS,
      provider,
      model,
      credentials
    ),
  });
  const clientFacingStream = wrapReadableStreamWithFinalize(finalStream, releaseTurnExecution);

  // ── Plugin onResponse hook (fire-and-forget) ──
  await runPluginOnResponseHook({
    requestId: traceId,
    body,
    model,
    provider,
    apiKeyInfo,
    headers: clientRawRequest?.headers,
    response: { status: 200, streamed: true },
  });

  const response = inheritCodexResponseFence(
    providerResponse,
    inheritEmptyTurnPolicy(
      providerResponse,
      new Response(clientFacingStream, {
        headers: responseHeaders,
      })
    )
  );
  turnExecutionHandedOffToStream = true;
  return {
    result: {
      success: true,
      response,
      ...(refusedBeforeContent && { refusedBeforeContent: true }),
    },
    carry: { onPipelineStreamError, onClientDisconnectFinalize, turnExecutionHandedOffToStream },
  };
}
