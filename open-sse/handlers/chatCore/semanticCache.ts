import { generateSignature, getCachedResponse, isCacheableForRead } from "@/lib/semanticCache";
import { calculateCost } from "@/lib/usage/costCalculator";
import { trackPendingRequest } from "@/lib/usageDb";
import { synthesizeOpenAiSseFromJson } from "../../utils/jsonToSse.ts";
import { attachTRouteAIMetaHeaders } from "@/domain/trouteaiResponseMeta";
import { extractUsageFromResponse } from "../usageExtractor.ts";
import { TROUTEAI_RESPONSE_HEADERS } from "@/shared/constants/headers";
import { echoModelInObject } from "../../services/responseModelEcho.ts";
import { semanticCacheConversation } from "./semanticCacheStore.ts";

export async function checkSemanticCache({
  semanticCacheEnabled,
  body,
  clientRawRequest,
  model,
  provider,
  stream,
  reqLogger,
  effectiveServiceTier,
  connectionId,
  startTime,
  log,
  persistAttemptLogs,
  apiKeyId,
  echoModel = null,
  requestedModel = null,
  cacheParams,
}: {
  semanticCacheEnabled: boolean;
  // Only the fields this read path actually touches are named; everything else
  // on the request body stays `unknown` via the index signature.
  body: Record<string, unknown> & { temperature?: number; top_p?: number };
  clientRawRequest: { headers?: unknown } | null;
  model: string;
  provider: string;
  stream: boolean;
  reqLogger: { logConvertedResponse: (response: Record<string, unknown>) => void };
  effectiveServiceTier: string | null | undefined;
  connectionId: string | null;
  startTime: number;
  log: { debug?: (...args: unknown[]) => void } | null;
  persistAttemptLogs: (args: unknown) => void;
  apiKeyId?: string | null;
  /** The name to answer with (the client's own string), or null to keep the stored one. */
  echoModel?: string | null;
  /** The model string the client sent, for the routing headers. */
  requestedModel?: string | null;
  /** semanticCacheParams() of this request; read from the body when not given. */
  cacheParams?: string | null;
}) {
  if (semanticCacheEnabled && isCacheableForRead(body, clientRawRequest?.headers)) {
    const signature = generateSignature(
      model,
      semanticCacheConversation(body, cacheParams),
      body.temperature,
      body.top_p,
      apiKeyId ?? undefined
    );
    const stored = getCachedResponse(signature);
    if (stored) {
      // The store keeps one object for every hit and other clients may have asked under
      // another name: answer with a copy that carries this client's name.
      const cached = echoModel ? echoModelInObject(structuredClone(stored), echoModel) : stored;
      log?.debug?.("CACHE", `Semantic cache HIT for ${model} (stream=${stream})`);
      reqLogger.logConvertedResponse(cached as Record<string, unknown>);
      const cachedUsage =
        extractUsageFromResponse(cached as Record<string, unknown>, provider) ||
        ((cached as Record<string, unknown>)?.usage as Record<string, unknown> | undefined);
      const cachedCost = cachedUsage
        ? await calculateCost(provider, model, cachedUsage as Record<string, number>, {
            serviceTier: effectiveServiceTier,
          })
        : 0;
      persistAttemptLogs({
        status: 200,
        tokens: (cached as Record<string, unknown>)?.usage,
        responseBody: cached,
        providerRequest: null,
        providerResponse: null,
        clientResponse: cached,
        cacheSource: "semantic",
      });
      trackPendingRequest(model, provider, connectionId, false);
      const cachedSse = stream ? synthesizeOpenAiSseFromJson(JSON.stringify(cached)) : "";
      const headers: Record<string, string> = {
        "Content-Type": cachedSse ? "text/event-stream" : "application/json",
        [TROUTEAI_RESPONSE_HEADERS.cache]: "HIT",
      };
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
        response: new Response(cachedSse || JSON.stringify(cached), {
          headers,
        }),
      };
    }
  }
  return null;
}
