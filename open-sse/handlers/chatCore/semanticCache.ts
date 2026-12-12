import {
  generateSignature,
  getCachedResponseEntry,
  isCacheableForRead,
  recordSemanticCacheHit,
  recordSemanticCacheMiss,
} from "@/lib/semanticCache";
import { calculateCost } from "@/lib/usage/costCalculator";
import { isSemanticCacheDbEnabled } from "@/lib/db/databaseSettings";
import { trackPendingRequest } from "@/lib/usageDb";
import { finalizePendingRequestById } from "@/lib/usage/usageHistory";
import type { PendingRequestScope } from "@/lib/usage/pendingRequestScope";
import { synthesizeOpenAiSseFromJson } from "../../utils/jsonToSse.ts";
import { attachTRouteAIMetaHeaders } from "@/domain/trouteaiResponseMeta";
import { extractUsageFromResponse } from "../usageExtractor.ts";
import { TROUTEAI_RESPONSE_HEADERS } from "@/shared/constants/headers";
import { echoModelInObject } from "../../services/responseModelEcho.ts";
import { getSemanticCacheManager } from "../../services/cache/semanticCacheManager.ts";
import { semanticCacheConversation } from "./semanticCacheStore.ts";
import { FORMATS } from "../../translator/formats.ts";
import { getHeaderValueCaseInsensitive } from "./headers.ts";
import { resolveChatCoreRequestFormat } from "./requestFormat.ts";

/**
 * A hit is served as stored (JSON), or as Chat Completions SSE built from it. Serve it only when
 * that is the wire format this client reads; otherwise it is a miss. A miss costs one upstream
 * call, a reply in the wrong format breaks the client. With no known client format (no endpoint),
 * any stored answer shape is served as JSON and only a Chat answer as SSE.
 */
export function canReplayCachedResponse(
  cached: Record<string, unknown>,
  clientFormat: string | null,
  stream: boolean
): boolean {
  const isChat = Array.isArray(cached.choices);
  if (stream) return isChat && (clientFormat === null || clientFormat === FORMATS.OPENAI);
  if (clientFormat === FORMATS.OPENAI) return isChat;
  if (clientFormat === FORMATS.CLAUDE) return cached.type === "message";
  if (clientFormat === FORMATS.OPENAI_RESPONSES) return cached.object === "response";
  if (clientFormat === null) {
    return isChat || cached.type === "message" || cached.object === "response";
  }
  return false;
}

function clientFormatOf(
  clientRawRequest: { headers?: unknown; endpoint?: unknown } | null,
  body: Record<string, unknown>,
  provider: string
): string | null {
  if (typeof clientRawRequest?.endpoint !== "string" || !clientRawRequest.endpoint) return null;
  const headers = (clientRawRequest.headers ?? null) as Headers | Record<string, unknown> | null;
  const userAgent = getHeaderValueCaseInsensitive(headers, "user-agent");
  return resolveChatCoreRequestFormat({
    clientRawRequest: { endpoint: clientRawRequest.endpoint, headers },
    body,
    provider,
    userAgent: typeof userAgent === "string" ? userAgent : null,
  }).clientResponseFormat;
}

/**
 * Close the pending entry of the request a hit answers. By its id when the caller has one: two
 * requests in flight for the same model and connection are told apart, and the entry is found
 * even when it was registered under the connection the credentials named. A request with no
 * entry (no connection) only gets its counter taken back, as before.
 */
function finishPendingHit(
  scope: PendingRequestScope | null | undefined,
  cached: unknown,
  fallback: { model: string; provider: string; connectionId: string | null }
): void {
  const identity = scope ? (scope.owner ?? (scope.id || null)) : null;
  if (identity && finalizePendingRequestById(identity, { status: 200, clientResponse: cached })) {
    return;
  }
  trackPendingRequest(
    scope?.model ?? fallback.model,
    scope?.provider ?? fallback.provider,
    scope ? scope.connectionId : fallback.connectionId,
    false
  );
}

export function isSemanticCacheEnabled(
  settings: Record<string, unknown>,
  apiKeyInfo?: { cacheDefaultMode?: unknown } | null
): boolean {
  // Use the same decision for lookup and both response-store paths. The database
  // toggle lives outside the general settings namespace.
  return (
    apiKeyInfo?.cacheDefaultMode !== "bypass" &&
    settings.semanticCacheEnabled !== false &&
    isSemanticCacheDbEnabled()
  );
}

export async function checkSemanticCache({
  semanticCacheEnabled,
  body,
  clientRawRequest,
  model,
  provider,
  stream,
  reqLogger,
  effectiveServiceTier,
  connectionId = null,
  pendingScope,
  startTime,
  log,
  persistAttemptLogs,
  apiKeyId,
  cacheDefaultMode,
  echoModel = null,
  requestedModel = null,
  cacheParams,
  clientResponseFormat,
}: {
  semanticCacheEnabled: boolean;
  // Only the fields this read path actually touches are named; everything else
  // on the request body stays `unknown` via the index signature.
  body: Record<string, unknown> & { temperature?: number; top_p?: number };
  clientRawRequest: { headers?: unknown; endpoint?: unknown } | null;
  model: string;
  provider: string;
  stream: boolean;
  reqLogger: { logConvertedResponse: (response: Record<string, unknown>) => void };
  effectiveServiceTier: string | null | undefined;
  connectionId?: string | null;
  /** The pending entry of this request, so a hit closes exactly that one. */
  pendingScope?: PendingRequestScope | null;
  startTime: number;
  log: { debug?: (...args: unknown[]) => void } | null;
  persistAttemptLogs: (args: unknown) => void;
  apiKeyId?: string | null;
  cacheDefaultMode?: "legacy" | "bypass" | null;
  /** The name to answer with (the client's own string), or null to keep the stored one. */
  echoModel?: string | null;
  /** The model string the client sent, for the routing headers. */
  requestedModel?: string | null;
  /** semanticCacheParams() of this request; read from the body when not given. */
  cacheParams?: string | null;
  /** The wire format the client reads; worked out from the endpoint when not given. */
  clientResponseFormat?: string | null;
}) {
  if (provider === "muse-code" || cacheDefaultMode === "bypass") return null;
  if (!semanticCacheEnabled || !isCacheableForRead(body, clientRawRequest?.headers)) return null;

  const signature = generateSignature(
    model,
    semanticCacheConversation(body, cacheParams),
    body.temperature,
    body.top_p,
    apiKeyId ?? undefined
  );

  // The optional similarity layer (off unless configured) is asked first; then the exact store.
  const manager = getSemanticCacheManager();
  const managerResult = await manager.lookup({
    body,
    headers: clientRawRequest?.headers,
    model,
    provider,
    stream,
    apiKeyId: apiKeyId ?? undefined,
    cacheDefaultMode,
  });
  const managerEntry = managerResult.hit ? managerResult.entry : undefined;
  // Counted below, once it is known whether this entry is served.
  const entry = managerEntry ? null : getCachedResponseEntry(signature, false);
  const stored = (managerEntry?.response ?? entry?.response) as
    Record<string, unknown> | null | undefined;
  if (!stored) return null;

  const clientFormat =
    clientResponseFormat === undefined
      ? clientFormatOf(clientRawRequest, body, provider)
      : (clientResponseFormat ?? null);
  if (!canReplayCachedResponse(stored, clientFormat, stream)) {
    if (entry) recordSemanticCacheMiss();
    log?.debug?.(
      "CACHE",
      `Semantic cache entry not served: not replayable as ${clientFormat} (stream=${stream})`
    );
    return null;
  }

  const hitType = managerEntry ? managerResult.type || "exact" : "exact";
  const tokensSaved = managerEntry ? (managerResult.tokensSaved ?? 0) : (entry?.tokensSaved ?? 0);
  if (managerEntry) {
    const hitSignature = managerEntry.signature || managerEntry.hash;
    if (hitSignature) recordSemanticCacheHit(hitSignature, tokensSaved);
  } else {
    recordSemanticCacheHit(signature, tokensSaved, entry?.fromMemory !== true);
  }
  // The store keeps one object for every hit and other clients may have asked under
  // another name: answer with a copy that carries this client's name.
  const cached = echoModel ? echoModelInObject(structuredClone(stored), echoModel) : stored;
  log?.debug?.("CACHE", `Semantic cache HIT (${hitType}) for ${model} (stream=${stream})`);
  reqLogger.logConvertedResponse(cached as Record<string, unknown>);
  const cachedUsage =
    extractUsageFromResponse(cached as Record<string, unknown>, provider) ||
    ((cached as Record<string, unknown>)?.usage as Record<string, unknown> | undefined);
  // Entries written before the cost was stored, and streamed writes, price the stored usage.
  const originalCostUsd = managerEntry ? managerEntry.originalCostUsd : entry?.originalCostUsd;
  const cachedCost =
    originalCostUsd ??
    (cachedUsage
      ? await calculateCost(provider, model, cachedUsage as Record<string, number>, {
          serviceTier: effectiveServiceTier,
        })
      : 0);
  persistAttemptLogs({
    status: 200,
    tokens: (cached as Record<string, unknown>)?.usage,
    responseBody: cached,
    providerRequest: null,
    providerResponse: null,
    clientResponse: cached,
    // Both hit types are served without an upstream call.
    cacheSource: "semantic",
  });
  finishPendingHit(pendingScope, cached, { model, provider, connectionId });
  const cachedSse = !stream
    ? ""
    : managerEntry && !echoModel
      ? manager.synthesizeSseFromEntry(managerEntry)
      : synthesizeOpenAiSseFromJson(JSON.stringify(cached));
  const headers: Record<string, string> = {
    "Content-Type": cachedSse ? "text/event-stream" : "application/json",
    [TROUTEAI_RESPONSE_HEADERS.cache]: "HIT",
    // Served from the cache: the latency is not an upstream latency.
    [TROUTEAI_RESPONSE_HEADERS.cacheLatency]: "synthetic",
    [TROUTEAI_RESPONSE_HEADERS.savingsTokens]: String(tokensSaved),
  };
  if (hitType === "semantic" && typeof managerResult.similarity === "number") {
    headers[TROUTEAI_RESPONSE_HEADERS.cacheSimilarity] = managerResult.similarity.toFixed(4);
  }
  // A replayed stream skips the central response-header path, so a reverse proxy must be told
  // here not to buffer it.
  if (cachedSse) headers["X-Accel-Buffering"] = "no";
  // A cache HIT serves WITHOUT an upstream call, so the incremental cost billed to
  // the client is 0 (consumers that sum X-TRouteAI-Response-Cost must not charge for
  // hits). The original/would-have-been cost is surfaced via X-TRouteAI-Cost-Saved.
  attachTRouteAIMetaHeaders(headers, {
    provider,
    model,
    requestedModel,
    cacheHit: true,
    latencyMs: Date.now() - startTime,
    usage: cachedUsage,
    costUsd: 0,
    costSavedUsd: cachedCost,
  });
  return {
    success: true,
    response: new Response(cachedSse || JSON.stringify(cached), { headers }),
  };
}
