import { createHash } from "node:crypto";
import { getIdempotencyKey, checkIdempotency } from "@/lib/idempotencyLayer";
import { calculateCost } from "@/lib/usage/costCalculator";
import { attachTRouteAIMetaHeaders } from "@/domain/trouteaiResponseMeta";
import { echoModelInObject } from "../../services/responseModelEcho.ts";
import type { EffectiveServiceTier } from "./serviceTier.ts";

type HeadersLike = Headers | Record<string, unknown> | null | undefined;
type IdempotencyRequest = { headers?: HeadersLike } | null | undefined;
type LoggerLike = { debug?: (...args: unknown[]) => void } | null | undefined;

/**
 * NEXA fusion-idempotency fix: compose the effective idempotency key from the raw
 * header key + target provider/model + a digest of the request messages.
 *
 * Why: combo-internal sub-requests (fusion panel members AND the judge) re-enter
 * chatCore SHARING the client's headers, so the raw `Idempotency-Key`/`x-request-id`
 * key was identical for all of them. A panel answer saved under the key and the
 * judge's check (~1ms later, well inside the 5s window) replayed it — the client
 * received a panel member's answer instead of the judge synthesis. Namespacing by
 * model separates panel members; the messages digest separates the judge even when
 * it reuses a panel member's model (the judge body appends the judge directive
 * turn). A genuine client retry (same key, same model, same body) still replays.
 *
 * The calling API key is part of the key too: two callers that send the same header key and the
 * same body must never get each other's answer. A retry from the same caller still replays.
 */
export function composeIdempotencyKey({
  rawKey,
  provider,
  model,
  messages,
  apiKeyId,
}: {
  rawKey: string | null | undefined;
  provider: string;
  model: string;
  messages: unknown;
  /** The calling API key's id; null or absent when the request carried none. */
  apiKeyId?: string | null;
}): string | null {
  if (!rawKey) return null;
  let digest = "";
  try {
    digest = createHash("sha256")
      .update(JSON.stringify(messages ?? ""))
      .digest("hex")
      .slice(0, 16);
  } catch {
    digest = "nodigest";
  }
  return `${rawKey}|${apiKeyId ?? ""}|${provider}|${model}|${digest}`;
}

/**
 * Resolve the request's idempotency key once and check the idempotency store. Returns the
 * resolved `idempotencyKey` alongside the cache `hit` so the caller can reuse the SAME key
 * for the later save path instead of re-deriving it — eliminating the dual-derivation that
 * the chatCore modularization introduced. (#3821-review LEDGER-6)
 */
export async function checkIdempotencyCache({
  clientRawRequest,
  provider,
  model,
  body,
  effectiveServiceTier,
  startTime,
  log,
  echoModel = null,
  requestedModel = null,
  apiKeyId = null,
}: {
  clientRawRequest: IdempotencyRequest;
  provider: string;
  model: string;
  body?: unknown;
  effectiveServiceTier: EffectiveServiceTier | null | undefined;
  startTime: number;
  log: LoggerLike;
  /** The name to answer with (the client's own string), or null to keep the stored one. */
  echoModel?: string | null;
  /** The model string the client sent, for the routing headers. */
  requestedModel?: string | null;
  /** The calling API key's id, so one caller's replay is never served to another. */
  apiKeyId?: string | null;
}): Promise<{ hit: { success: true; response: Response } | null; idempotencyKey: string | null }> {
  // NEXA fusion-idempotency fix: namespace the raw header key (see composeIdempotencyKey).
  const rawIdempotencyKey = getIdempotencyKey(clientRawRequest?.headers);
  const idempotencyKey = composeIdempotencyKey({
    rawKey: rawIdempotencyKey,
    provider,
    model,
    // The body is still in the client's shape here: a Responses request carries `input` and a
    // Gemini request `contents`, so those feed the digest when there are no `messages`.
    messages:
      (body as { messages?: unknown; input?: unknown; contents?: unknown } | undefined)?.messages ??
      (body as { input?: unknown } | undefined)?.input ??
      (body as { contents?: unknown } | undefined)?.contents,
    apiKeyId,
  });
  const cachedIdemp = checkIdempotency(idempotencyKey);
  if (cachedIdemp) {
    log?.debug?.("IDEMPOTENCY", `Hit for key=${idempotencyKey?.slice(0, 12)}...`);
    const idempotentUsage =
      cachedIdemp.response && typeof cachedIdemp.response === "object"
        ? ((cachedIdemp.response as Record<string, unknown>).usage as
            Record<string, unknown> | undefined)
        : undefined;
    const idempotentCost = idempotentUsage
      ? await calculateCost(provider, model, idempotentUsage as Record<string, number>, {
          serviceTier: effectiveServiceTier,
        })
      : 0;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-TRouteAI-Idempotent": "true",
    };
    attachTRouteAIMetaHeaders(headers, {
      provider,
      model,
      requestedModel,
      cacheHit: false,
      latencyMs: Date.now() - startTime,
      usage: idempotentUsage,
      costUsd: idempotentCost,
    });
    return {
      idempotencyKey,
      hit: {
        success: true,
        // a replay answers under the name this client sent, like the first answer did
        response: new Response(
          JSON.stringify(
            echoModel && cachedIdemp.response && typeof cachedIdemp.response === "object"
              ? echoModelInObject(structuredClone(cachedIdemp.response), echoModel)
              : cachedIdemp.response
          ),
          {
            status: cachedIdemp.status,
            headers,
          }
        ),
      },
    };
  }
  return { hit: null, idempotencyKey };
}
