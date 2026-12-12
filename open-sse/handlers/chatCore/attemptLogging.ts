import {
  TRANSPORT_ERROR_LABEL,
  NO_RESPONSE_LABEL,
  type HttpAttemptRecord,
} from "../../utils/upstreamHttp.ts";
import type {
  HttpAttemptCollector,
  HttpAttemptSelection,
} from "../../utils/providerHttpAttempts.ts";
/**
 * chatCore per-attempt logging persistence (Quality Gate v2 / Fase 9 — chatCore god-file
 * decomposition).
 *
 * Extracted from handleChatCore: persists one attempt's call log. Emits a provider.warning audit
 * event when the provider response carries warnings, fills the detailed pipeline payloads (when
 * detailed logging is on), and writes the bounded/truncated call-log row (request/response bodies
 * with the Claude prompt-cache meta attached). Best-effort: the saveCallLog write swallows its own
 * errors. The per-request context (provider/model/ids/combo/etc.) is threaded via `ctx` so the 16
 * call sites in the handler stay byte-identical; behaviour is unchanged.
 */

import { extractProviderWarnings } from "@/lib/compliance/providerAudit";
import { logAuditEvent } from "@/lib/compliance";
import { emit } from "@/lib/events/eventBus";
import { maybeLogToolCallSpecViolation } from "./toolCallSpecViolationAudit.ts";
import type { RequestCompletedPayload, RequestFailedPayload } from "@/lib/events/types";
import { saveCallLog, saveUpstreamHttpAttempt } from "@/lib/usageDb";
import { captureReasoningSnapshotMeta } from "@/lib/usage/callLogs";
import { FORMATS } from "../../translator/formats.ts";
import { takeEarlyKeepaliveBytes } from "../../utils/earlyKeepaliveByteBuffer.ts";
import { sanitizeErrorMessage } from "../../utils/error.ts";
import { isEstimatedUsage } from "../../utils/usageTracking.ts";
import { cloneBoundedChatLogPayload, truncateForLog } from "./logTruncation.ts";
import { attachLogMeta } from "./cacheUsageMeta.ts";
import {
  readAddedWait,
  readUpstreamDispatchedAt,
  queueWaitMsFromDispatch,
} from "../../utils/proxyFetch.ts";
import { discardSessionTurnAttempt } from "./sessionTurnAttempts.ts";
import { clientSessionIdFromRawRequest } from "./clientSessionId.ts";
import { measureContextTokenCounts } from "./contextTokenMeasurement.ts";

/**
 * Extract the OpenAI Responses API response id this attempt produced, so it
 * can be indexed for TRouteAI-native `previous_response_id` continuation
 * (see src/lib/db/responsesContinuationStore.ts). Only meaningful when the
 * client actually used the Responses endpoint -- a Chat Completions
 * `chatcmpl-*` id must never be mistaken for a Responses response id.
 *
 * A non-streaming clientResponse carries `id` directly. A streaming one goes
 * through clientPayloadCollector.build(), which always nests the caller's
 * summary under `.summary` (see createStructuredSSECollector in
 * streamPayloadCollector.ts) -- check both shapes rather than assuming one.
 */
export function extractResponsesId(sourceFormat: unknown, clientResponse: unknown): string | null {
  if (sourceFormat !== FORMATS.OPENAI_RESPONSES) return null;
  if (!clientResponse || typeof clientResponse !== "object") return null;
  const record = clientResponse as { id?: unknown; summary?: unknown };
  const directId = record.id;
  if (typeof directId === "string" && directId.length > 0) return directId;
  const summary = record.summary;
  if (summary && typeof summary === "object") {
    const summaryId = (summary as { id?: unknown }).id;
    if (typeof summaryId === "string" && summaryId.length > 0) return summaryId;
  }
  return null;
}

export type PersistAttemptLogsArgs = {
  upstreamHttpSelection?: HttpAttemptSelection | null;
  status: number;
  tokens?: unknown;
  usageEstimated?: boolean | null;
  responseBody?: unknown;
  error?: string | null;
  providerRequest?: unknown;
  providerResponse?: unknown;
  clientResponse?: unknown;
  claudeCacheMeta?: Record<string, unknown>;
  claudeCacheUsageMeta?: Record<string, unknown>;
  geminiPromptCache?: Record<string, unknown> | null;
  cacheSource?: "upstream" | "semantic";
  /**
   * time to the first forwarded stream chunk (ms), as measured by
   * streamTiming for THIS attempt. Streaming completions pass it;
   * non-streaming paths leave it undefined (column NULL).
   */
  ttft?: number | null;
  generationMs?: number;
  maxOutputGapMs?: number | null;
  /**
   * Model that served the reply when a model-family fallback changed it. The call log's `model`
   * column then names the served model; `requested_model` keeps what the client asked for.
   */
  servedModel?: string | null;
  /**
   * Encrypted-reasoning observation from the stream loops (flag + wall-clock
   * duration only). Efforts are read at the sink from the request bodies.
   */
  reasoningMeta?: {
    encryptedSeen: boolean;
    durationMs: number | null;
  } | null;
};

export type PersistAttemptLogsContext = {
  httpAttempts?: HttpAttemptCollector;
  /** Per-attempt trace id — MUST match the id emitted in `request.started` so the live
   * dashboard can pair the terminal event and clear the topology node's active pulse. */
  traceId: string;
  provider: string | null | undefined;
  connectionId: string | null | undefined;
  model: string | null | undefined;
  skillRequestId: string;
  detailedLoggingEnabled: boolean;
  reqLogger: { getPipelinePayloads?: () => Record<string, unknown> | undefined } | null | undefined;
  pendingRequestId: unknown;
  pendingRequestGeneration?: string;
  clientRawRequest: { endpoint?: string; headers?: unknown; body?: unknown } | null | undefined;
  /** This attempt's agent context; identifies the attempt whose session turn a failure drops. */
  agentContext?: object | null;
  requestedModel: unknown;
  credentials: { connectionId?: string } | null | undefined;
  startTime: number;
  body: unknown;
  sourceFormat: unknown;
  targetFormat: unknown;
  comboName: unknown;
  comboStepId: unknown;
  comboExecutionKey: unknown;
  tokensCompressed: unknown;
  apiKeyInfo: { id?: string | null; name?: string | null } | null | undefined;
  noLogEnabled: unknown;
  correlationId?: string | null;
  modelPinned?: boolean;
  /** caller-supplied X-TRouteAI-Session-Id header, only set when the header was
   * explicitly present (never synthesized from skillRequestId) — persisted as call_logs.session_tag
   * for per-session cost attribution. */
  sessionTag?: string | null;
  /** Why this answer is not the first choice (X-TRouteAI-Fallback), read when the row is written. */
  answerFallback?: () => { fallback: string; attempts: number };
};

function toConnectionId(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function buildAccountRotationMeta(
  provider: string | null | undefined,
  initialConnectionId: string | null,
  finalConnectionId: string | null
) {
  if (provider !== "codex" || !initialConnectionId || !finalConnectionId) return null;
  if (initialConnectionId === finalConnectionId) return null;

  return {
    codexAccountRotation: {
      initialConnectionId,
      finalConnectionId,
    },
  };
}

/**
 * Pure resolver for the terminal request-lifecycle dashboard event. Extracted so the
 * "stuck green" latch fix (emitting request.completed/failed to clear the live topology
 * node) is unit-testable without the DB write in persistAttemptLogs. A 2xx/3xx status
 * with no error is a completion; everything else (including a missing/odd status) is a
 * failure. `id` mirrors the `traceId` used by the paired `request.started`.
 */
export function resolveRequestLifecycleEvent(input: {
  traceId: string;
  status: number;
  error?: string | null;
  model?: string | null;
  provider?: string | null;
  comboName?: unknown;
  tokens?: unknown;
  latencyMs: number;
}):
  | { name: "request.completed"; payload: RequestCompletedPayload }
  | { name: "request.failed"; payload: RequestFailedPayload } {
  const { traceId, status, error, model, provider, comboName, tokens, latencyMs } = input;
  const succeeded = typeof status === "number" && status >= 200 && status < 400 && !error;
  const resolvedComboName = typeof comboName === "string" && comboName ? comboName : undefined;
  if (succeeded) {
    const tokenBag = (tokens && typeof tokens === "object" ? tokens : {}) as Record<
      string,
      unknown
    >;
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    return {
      name: "request.completed",
      payload: {
        id: traceId,
        status: "success",
        model: model || "unknown",
        provider: provider || "unknown",
        tokensInput: num(tokenBag.input ?? tokenBag.prompt_tokens ?? tokenBag.inputTokens),
        tokensOutput: num(tokenBag.output ?? tokenBag.completion_tokens ?? tokenBag.outputTokens),
        latencyMs,
        comboName: resolvedComboName,
      },
    };
  }
  return {
    name: "request.failed",
    payload: {
      id: traceId,
      // Dashboard listeners and event history cross a public WebSocket boundary. Keep the raw
      // diagnostic in the call log/pipeline above, but expose only the canonical safe projection.
      error: sanitizeErrorMessage(error || `HTTP ${status}`),
      statusCode: typeof status === "number" ? status : undefined,
      latencyMs,
      model: model || undefined,
      provider: provider || undefined,
    },
  };
}

type HttpAttemptLogContext = Pick<
  PersistAttemptLogsContext,
  "httpAttempts" | "correlationId" | "traceId" | "noLogEnabled" | "apiKeyInfo" | "comboName"
>;

function toUpstreamHttpAttemptLog(
  send: HttpAttemptRecord,
  groupId: string,
  ctx: HttpAttemptLogContext
): Parameters<typeof saveUpstreamHttpAttempt>[0] {
  return {
    timestamp: new Date(send.endedAt ?? send.cutoffAt ?? send.startedAt).toISOString(),
    method: send.method,
    path: send.endpoint,
    status: send.status ?? 0,
    model: send.model,
    provider: send.provider,
    connectionId: send.connectionId,
    duration: send.durationMs ?? 0,
    error:
      send.outcome === "transport_error"
        ? TRANSPORT_ERROR_LABEL
        : send.outcome === "no_response_observed"
          ? NO_RESPONSE_LABEL
          : null,
    correlationId: ctx.correlationId || ctx.traceId,
    noLog: Boolean(ctx.noLogEnabled),
    apiKeyId: ctx.apiKeyInfo?.id,
    apiKeyName: ctx.apiKeyInfo?.name,
    comboName: ctx.comboName,
    upstreamHttp: { version: 1, groupId, role: "attempt", send },
  };
}

/** One synchronous seal shared by terminal logging and exits before stream handoff. */
export function drainUpstreamHttpAttempts(
  ctx: HttpAttemptLogContext,
  args?: Pick<PersistAttemptLogsArgs, "upstreamHttpSelection" | "status" | "error">
) {
  try {
    const observed = ctx.httpAttempts?.drain(
      args?.upstreamHttpSelection ?? null,
      args?.status,
      args?.error
    );
    if (observed) {
      for (const send of observed.records) {
        if (send.id === observed.summary.send?.id) continue;
        try {
          saveUpstreamHttpAttempt(
            toUpstreamHttpAttemptLog(send, observed.summary.groupId, ctx)
          ).catch(() => {});
        } catch {}
      }
    }
    return observed?.summary;
  } catch {
    return undefined;
  }
}

export function persistAttemptLogs(args: PersistAttemptLogsArgs, ctx: PersistAttemptLogsContext) {
  const upstreamHttp = drainUpstreamHttpAttempts(ctx, args);
  const {
    status,
    tokens,
    responseBody,
    error,
    providerRequest,
    providerResponse,
    clientResponse,
    claudeCacheMeta,
    claudeCacheUsageMeta,
    geminiPromptCache,
    cacheSource,
    ttft,
  } = args;
  const {
    traceId,
    provider,
    connectionId,
    skillRequestId,
    detailedLoggingEnabled,
    reqLogger,
    clientRawRequest,
    requestedModel,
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
    sessionTag,
    answerFallback,
  } = ctx;
  // A non-200 outcome means the client did not get this attempt's reply.
  if (status !== 200) discardSessionTurnAttempt(clientRawRequest?.body, ctx.agentContext);
  const model = args.servedModel || ctx.model;
  const initialConnectionId = toConnectionId(connectionId);
  const finalConnectionId = toConnectionId(credentials?.connectionId) || initialConnectionId;
  const accountRotationMeta = buildAccountRotationMeta(
    provider,
    initialConnectionId,
    finalConnectionId
  );

  const retainedResponse = responseBody ?? (status >= 400 ? providerResponse : undefined);
  // Keep reasoning observability even though no-log policy discards all
  // request/response payloads. Only source and character-count scalars survive.
  const noLogReasoningSnapshot = noLogEnabled
    ? captureReasoningSnapshotMeta(retainedResponse)
    : null;

  const providerWarnings = extractProviderWarnings(providerResponse, clientResponse, responseBody);
  if (providerWarnings.length > 0) {
    logAuditEvent({
      action: "provider.warning",
      actor: "system",
      target: [provider, finalConnectionId].filter(Boolean).join(":") || provider || model,
      resourceType: "provider_warning",
      status: "warning",
      requestId: skillRequestId,
      details: {
        provider,
        model,
        connectionId: finalConnectionId,
        httpStatus: status,
        warnings: providerWarnings,
      },
    });
  }

  // Detect against the live response.
  maybeLogToolCallSpecViolation({
    responseBody,
    provider,
    model,
    connectionId: finalConnectionId,
    httpStatus: status,
    requestId: skillRequestId,
  });

  const capturedPipeline = reqLogger?.getPipelinePayloads?.() ?? null;
  const pipelinePayloads = detailedLoggingEnabled
    ? (capturedPipeline ?? {})
    : capturedPipeline?.routeDecision
      ? { routeDecision: capturedPipeline.routeDecision }
      : null;

  if (pipelinePayloads) {
    if (providerRequest !== undefined && !pipelinePayloads.providerRequest) {
      pipelinePayloads.providerRequest = providerRequest as Record<string, unknown>;
    }
    if (providerResponse !== undefined && !pipelinePayloads.providerResponse) {
      pipelinePayloads.providerResponse = providerResponse as Record<string, unknown>;
    }
    if (clientResponse !== undefined) {
      pipelinePayloads.clientResponse = clientResponse as Record<string, unknown>;
    }
    if (error) {
      pipelinePayloads.error = {
        ...(typeof pipelinePayloads.error === "object" && pipelinePayloads.error
          ? (pipelinePayloads.error as Record<string, unknown>)
          : {}),
        message: error,
      };
    }
    // withEarlyStreamKeepalive writes keepalive/startup/error frames directly
    // to the client from OUTSIDE this handler's own reqLogger, so they never
    // reach reqLogger.appendConvertedChunk. correlationId is the only thing
    // both sides share (see earlyKeepaliveByteBuffer.ts's file doc for why);
    // merge here, once, right before persistence, prepended in send order.
    if (detailedLoggingEnabled && correlationId) {
      const earlyClientBytes = takeEarlyKeepaliveBytes(correlationId);
      if (earlyClientBytes.length > 0) {
        const existingStreamChunks =
          (pipelinePayloads.streamChunks as { client?: string[] } | undefined) ?? {};
        pipelinePayloads.streamChunks = {
          ...existingStreamChunks,
          client: [...earlyClientBytes, ...(existingStreamChunks.client ?? [])],
        };
      }
    }
  }

  // Primary key is a fresh UUID from saveCallLog, not traceId. Attempts share
  // pendingRequestId and must not share the row key. correlationId still
  // pairs the row with request.started. pendingRequestId is NOT the row key: it only
  // routes token usage and generation-checked persistence linkage to the live preview.
  // Late read of the per-request added wait published on the ALS
  // capture sink by the executor. Fail-soft: null outside a capture or when
  // nothing was published — the row stores NULL (no wait), never throws.
  const addedWait = readAddedWait();
  // First-upstream-dispatch stamp for queue_wait_ms: how long this execution
  // waited inside TRouteAI (scheduling, translation, parking) before the
  // first byte left for the provider. Null when nothing was dispatched
  // (rejected before egress) — mirrors the addedWait late-read above.
  const upstreamDispatchedAt = readUpstreamDispatchedAt();
  saveCallLog({
    upstreamHttp: upstreamHttp?.total ? upstreamHttp : null,
    pendingRequestId: ctx.pendingRequestId,
    pendingRequestGeneration: ctx.pendingRequestGeneration,
    method: "POST",
    path: clientRawRequest?.endpoint || "/v1/chat/completions",
    status,
    model,
    requestedModel,
    provider,
    connectionId: finalConnectionId || undefined,
    duration: Date.now() - startTime,
    ttftMs: typeof ttft === "number" && Number.isFinite(ttft) && ttft >= 0 ? ttft : null,
    generationMs: args.generationMs,
    maxOutputGapMs: args.maxOutputGapMs,
    tokens: tokens || {},
    // Estimated-token flag, computed here where tokens still carry the marker
    // (it does not survive spreads or JSON round-trips to the sink).
    usageEstimated: args.usageEstimated ?? (isEstimatedUsage(tokens) ? true : null),
    // Encrypted-reasoning observation: stream-side flag plus duration, and
    // the two request bodies so the sink can read effort values
    // (requested from the client body, upstream from the post-strip body).
    reasoningMeta: noLogReasoningSnapshot
      ? { ...(args.reasoningMeta ?? {}), ...noLogReasoningSnapshot }
      : (args.reasoningMeta ?? null),
    clientRequestBody: body ?? null,
    upstreamRequestBody: providerRequest ?? null,
    requestBody: noLogEnabled
      ? null
      : cloneBoundedChatLogPayload(
          attachLogMeta(truncateForLog(body as Record<string, unknown>), {
            ...accountRotationMeta,
            claudePromptCache: claudeCacheMeta,
            geminiPromptCache,
          })
        ),
    responseBody: noLogEnabled
      ? null
      : cloneBoundedChatLogPayload(
          attachLogMeta(truncateForLog(retainedResponse as Record<string, unknown>), {
            ...accountRotationMeta,
            claudePromptCache: claudeCacheMeta
              ? {
                  applied: claudeCacheMeta.applied,
                  totalBreakpoints: claudeCacheMeta.totalBreakpoints,
                  anthropicBeta: claudeCacheMeta.anthropicBeta,
                }
              : null,
            claudePromptCacheUsage: claudeCacheUsageMeta,
            geminiPromptCache,
            // Operators can tell estimated token counts (and the cost derived from them)
            // apart from provider-reported ones. Log-only: billing is unchanged.
            usageEstimated: isEstimatedUsage(tokens) ? true : null,
          })
        ),
    error: error || null,
    sourceFormat,
    targetFormat,
    comboName,
    comboStepId,
    comboExecutionKey,
    tokensCompressed,
    cacheSource: cacheSource === "semantic" ? "semantic" : "upstream",
    apiKeyId: apiKeyInfo?.id || null,
    apiKeyName: apiKeyInfo?.name || null,
    noLog: noLogEnabled,
    pipelinePayloads,
    correlationId: correlationId || traceId,
    modelPinned: modelPinned || false,
    sessionTag: sessionTag || null,
    ...(() => {
      const facts = answerFallback?.();
      return { fallback: facts?.fallback || null, fallbackAttempts: facts?.attempts ?? 0 };
    })(),
    contextTokenCounts:
      status === 200 && cacheSource !== "semantic"
        ? measureContextTokenCounts(providerRequest)
        : undefined,
    clientSessionId: clientSessionIdFromRawRequest(clientRawRequest),
    responseId: extractResponsesId(sourceFormat, clientResponse),
    addedWaitMs: addedWait?.ms ?? null,
    queueWaitMs: queueWaitMsFromDispatch(upstreamDispatchedAt, startTime),
    addedWaitCause: addedWait?.cause ?? null,
  }).catch(() => {});

  // Emit the terminal request-lifecycle event to the live dashboard bus. `request.started`
  // is emitted in chatCore with this same `traceId`; without a matching completed/failed the
  // client's active-request map never drains, so the topology node stays green forever (the
  // "stuck green" latch — request.completed/failed were declared + consumed but never emitted).
  // Deferred via setImmediate to keep it off the response hot path, mirroring request.started.
  setImmediate(() => {
    const lifecycle = resolveRequestLifecycleEvent({
      traceId,
      status,
      error: error,
      model,
      provider,
      comboName,
      tokens,
      latencyMs: Date.now() - startTime,
    });
    if (lifecycle.name === "request.completed") {
      emit("request.completed", lifecycle.payload);
    } else {
      emit("request.failed", lifecycle.payload);
    }
  });
}
