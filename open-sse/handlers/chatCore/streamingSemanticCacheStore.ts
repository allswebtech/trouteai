/**
 * chatCore streaming semantic-cache store (chatCore god-file
 * decomposition).
 *
 * Extracted from handleChatCore's onStreamComplete callback: after a 200 streaming response is
 * assembled, store it under its signature so a future temp=0 request can be served from cache.
 * Side-effect only (cache write + debug log), wrapped in fail-open try/catch. Only a whole,
 * reusable answer is stored: not one the stream summary may have cut, not a refusal or a cut
 * finish, no tool calls, and never when masking rewrote the client's copy of the stream.
 */
import {
  generateSignature as defaultGenerateSignature,
  setCachedResponse as defaultSetCachedResponse,
  isCacheableForWrite as defaultIsCacheableForWrite,
  isTruncatedStreamBody as defaultIsTruncatedStreamBody,
  isRefusalOrUnavailableCompletion as defaultIsRefusalOrUnavailableCompletion,
} from "@/lib/semanticCache";
import { isFeatureFlagEnabled as defaultIsFeatureFlagEnabled } from "@/shared/utils/featureFlags";
import { isSmallEnoughForSemanticCache as defaultIsSmallEnough } from "../../utils/estimateSize.ts";
import { getSemanticCacheManager } from "../../services/cache/semanticCacheManager.ts";
import { isReusableAnswer, semanticCacheConversation } from "./semanticCacheStore.ts";

type LoggerLike = { debug?: (...args: unknown[]) => void } | null | undefined;

type CacheBody = {
  messages?: unknown;
  input?: unknown;
  temperature?: number;
  top_p?: number;
};

export interface StreamingSemanticCacheStoreDeps {
  isCacheableForWrite: typeof defaultIsCacheableForWrite;
  /** Optional so callers and checks that pass their own deps keep working. */
  isTruncatedStreamBody?: typeof defaultIsTruncatedStreamBody;
  isRefusalOrUnavailableCompletion?: typeof defaultIsRefusalOrUnavailableCompletion;
  isFeatureFlagEnabled?: typeof defaultIsFeatureFlagEnabled;
  isSmallEnoughForSemanticCache: typeof defaultIsSmallEnough;
  generateSignature: typeof defaultGenerateSignature;
  setCachedResponse: typeof defaultSetCachedResponse;
}

const DEFAULT_DEPS: StreamingSemanticCacheStoreDeps = {
  isCacheableForWrite: defaultIsCacheableForWrite,
  isTruncatedStreamBody: defaultIsTruncatedStreamBody,
  isRefusalOrUnavailableCompletion: defaultIsRefusalOrUnavailableCompletion,
  isFeatureFlagEnabled: defaultIsFeatureFlagEnabled,
  isSmallEnoughForSemanticCache: defaultIsSmallEnough,
  generateSignature: defaultGenerateSignature,
  setCachedResponse: defaultSetCachedResponse,
};

interface StreamingCacheArgs {
  enabled: boolean;
  streamStatus: number;
  streamResponseBody: Record<string, unknown> | null | undefined;
  body: CacheBody;
  headers: unknown;
  model: string;
  provider?: string;
  apiKeyId?: string;
  streamUsage?: Record<string, unknown> | null;
  log?: LoggerLike;
  /** semanticCacheParams() of the request as it was at the cache read. */
  cacheParams?: string | null;
  /** Reversible PII vault minted tokens: a cached copy would replay unresolvable tokens. */
  piiTokensMinted?: boolean;
  /**
   * A masking transform (PII sanitization) rewrote the client's copy of the stream, so the
   * assembled body is unmasked. When not given, the same gate the streaming pipeline uses decides.
   */
  maskingActive?: boolean;
}

function streamTokensSaved(streamUsage: Record<string, unknown> | null | undefined): number {
  const u = streamUsage as Record<string, unknown> | null;
  return (Number(u?.prompt_tokens ?? 0) || 0) + (Number(u?.completion_tokens ?? 0) || 0);
}

function writeStreamingCacheEntry(
  args: StreamingCacheArgs,
  deps: StreamingSemanticCacheStoreDeps
): void {
  try {
    const cleanBody = asStoredCompletion(args.streamResponseBody as Record<string, unknown>, args);
    if (!deps.isSmallEnoughForSemanticCache(cleanBody)) return;
    const sig = deps.generateSignature(
      args.model,
      semanticCacheConversation(args.body, args.cacheParams),
      args.body.temperature,
      args.body.top_p,
      args.apiKeyId ?? undefined
    );
    const tokensSaved = streamTokensSaved(args.streamUsage);
    deps.setCachedResponse(sig, args.model, cleanBody, tokensSaved);
    args.log?.debug?.(
      "CACHE",
      `Stored streaming response for ${args.model} (${tokensSaved} tokens)`
    );
    getSemanticCacheManager()
      .store({
        body: args.body as Record<string, unknown>,
        headers: args.headers,
        response: cleanBody,
        model: args.model,
        provider: args.provider || (cleanBody.provider as string) || "",
        apiKeyId: args.apiKeyId,
        signature: sig,
        tokensSaved,
      })
      .catch(() => {});
  } catch {
    // Cache write failed — non-critical
  }
}

/**
 * The assembled stream body is a bare `{ choices, usage }`. Store it as a complete
 * `chat.completion` so a later non-streamed hit gets a valid body, with each choice's index.
 */
function asStoredCompletion(
  streamed: Record<string, unknown>,
  args: StreamingCacheArgs
): Record<string, unknown> {
  const nowMs = Date.now();
  const body: Record<string, unknown> = {
    id: `chatcmpl-${nowMs}`,
    object: "chat.completion",
    created: Math.floor(nowMs / 1000),
    model: args.model,
    ...streamed,
  };
  if (Array.isArray(streamed.choices)) {
    body.choices = streamed.choices.map((choice, index) =>
      choice && typeof choice === "object" ? { index, ...(choice as object) } : choice
    );
  }
  delete body._streamed;
  return body;
}

function isMaskingActive(args: StreamingCacheArgs, deps: StreamingSemanticCacheStoreDeps) {
  if (typeof args.maskingActive === "boolean") return args.maskingActive;
  try {
    return (deps.isFeatureFlagEnabled ?? defaultIsFeatureFlagEnabled)("PII_RESPONSE_SANITIZATION");
  } catch {
    // The flag cannot be read: treat masking as on, so an unmasked answer is never stored.
    return true;
  }
}

function isStorableStream(args: StreamingCacheArgs, deps: StreamingSemanticCacheStoreDeps) {
  const streamed = args.streamResponseBody;
  return (
    args.enabled &&
    args.provider !== "muse-code" &&
    !args.piiTokensMinted &&
    args.streamStatus === 200 &&
    !!streamed &&
    deps.isCacheableForWrite(args.body, args.headers) &&
    !(deps.isTruncatedStreamBody ?? defaultIsTruncatedStreamBody)(streamed) &&
    isReusableAnswer(streamed, deps) &&
    !isMaskingActive(args, deps)
  );
}

export function storeStreamingSemanticCacheResponse(
  args: StreamingCacheArgs,
  deps: StreamingSemanticCacheStoreDeps = DEFAULT_DEPS
): void {
  try {
    if (!isStorableStream(args, deps)) return;
  } catch {
    // A guard failed on an odd body: skip the write, never fail the answer.
    return;
  }
  writeStreamingCacheEntry(args, deps);
}
