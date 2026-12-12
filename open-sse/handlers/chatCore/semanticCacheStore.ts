/**
 * chatCore semantic-cache store.
 *
 * Extracted from handleChatCore's non-streaming success path (Phase 9.1): when semantic caching is
 * enabled and the request/response are cacheable, store the translated response under its signature
 * so a later temp=0 request can be served from cache. Side-effect only (cache write + debug log);
 * no early-return, no outer-variable reassignment. Only a complete, reusable answer is stored
 * (isReusableAnswer); tokens saved keep the `prompt + completion || 0` precedence.
 */
import {
  generateSignature as defaultGenerateSignature,
  setCachedResponse as defaultSetCachedResponse,
  isCacheableForWrite as defaultIsCacheableForWrite,
  isTruncatedCompletion as defaultIsTruncatedCompletion,
  isRefusalOrUnavailableCompletion as defaultIsRefusalOrUnavailableCompletion,
  responseCarriesToolCalls,
} from "@/lib/semanticCache";
import { isSmallEnoughForSemanticCache as defaultIsSmallEnough } from "../../utils/estimateSize.ts";
import { getSemanticCacheManager } from "../../services/cache/semanticCacheManager.ts";

type LoggerLike = { debug?: (...args: unknown[]) => void } | null | undefined;

type CacheBody = {
  messages?: unknown;
  input?: unknown;
  temperature?: number;
  top_p?: number;
};

type UsageLike = { prompt_tokens?: number; completion_tokens?: number } | null | undefined;

// Fields besides the conversation that change the answer. A stored answer is served only to a
// request with the same values; a request with none of them keeps the key it had. A field sent
// as null counts as not sent: null asks for the default, the same as leaving it out.
// service_tier is left out on purpose: it changes speed and price, not the answer.
const SEMANTIC_CACHE_PARAM_FIELDS = [
  "system",
  "instructions",
  "tools",
  "tool_choice",
  "functions",
  "function_call",
  "response_format",
  "text",
  "max_tokens",
  "max_completion_tokens",
  "max_output_tokens",
  "stop",
  "stop_sequences",
  "n",
  "seed",
  "top_k",
  "presence_penalty",
  "frequency_penalty",
  "logit_bias",
  "reasoning",
  "reasoning_effort",
  "thinking",
  "effort",
  "output_config",
  "verbosity",
  "parallel_tool_calls",
  "logprobs",
  "top_logprobs",
  "generationConfig",
  "generation_config",
  "prediction",
  "modalities",
  "audio",
  "web_search_options",
  "search_parameters",
] as const;

/**
 * The answer-changing fields of a request, as one string, or null when it has none. The
 * pipeline rewrites some of them (token fields, tools) before the store, so chatCore takes this
 * once at the cache read and hands the same value to the store.
 */
export function semanticCacheParams(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  const present: Record<string, unknown> = {};
  let found = false;
  for (const field of SEMANTIC_CACHE_PARAM_FIELDS) {
    if (record[field] != null) {
      present[field] = record[field];
      found = true;
    }
  }
  if (!found) return null;
  try {
    return JSON.stringify(present);
  } catch {
    return null;
  }
}

/** The conversation the cache signature reads: the messages (or input) and the params. */
export function semanticCacheConversation(
  body: CacheBody,
  params: string | null = semanticCacheParams(body)
): unknown {
  const conversation = body.messages ?? body.input;
  if (!params) return conversation;
  const items =
    typeof conversation === "string"
      ? [{ role: "user", content: conversation }]
      : Array.isArray(conversation)
        ? conversation
        : [];
  return [...items, { role: "x-trouteai-request-params", content: params }];
}

export interface SemanticCacheStoreDeps {
  isCacheableForWrite: typeof defaultIsCacheableForWrite;
  /** Optional so callers and checks that pass their own deps keep working. */
  isTruncatedCompletion?: typeof defaultIsTruncatedCompletion;
  isRefusalOrUnavailableCompletion?: typeof defaultIsRefusalOrUnavailableCompletion;
  isSmallEnoughForSemanticCache: typeof defaultIsSmallEnough;
  generateSignature: typeof defaultGenerateSignature;
  setCachedResponse: typeof defaultSetCachedResponse;
}

const DEFAULT_DEPS: SemanticCacheStoreDeps = {
  isCacheableForWrite: defaultIsCacheableForWrite,
  isTruncatedCompletion: defaultIsTruncatedCompletion,
  isRefusalOrUnavailableCompletion: defaultIsRefusalOrUnavailableCompletion,
  isSmallEnoughForSemanticCache: defaultIsSmallEnough,
  generateSignature: defaultGenerateSignature,
  setCachedResponse: defaultSetCachedResponse,
};

/**
 * A complete answer that can be served again: not cut by the token limit, not a refusal, block or
 * "no longer supported" notice, and without tool calls (a replayed call skips the tool run).
 */
export function isReusableAnswer(
  response: unknown,
  deps: Pick<SemanticCacheStoreDeps, "isTruncatedCompletion" | "isRefusalOrUnavailableCompletion">
): boolean {
  return !(
    (deps.isTruncatedCompletion ?? defaultIsTruncatedCompletion)(response) ||
    (deps.isRefusalOrUnavailableCompletion ?? defaultIsRefusalOrUnavailableCompletion)(response) ||
    responseCarriesToolCalls(response)
  );
}

export function storeSemanticCacheResponse(
  args: {
    enabled: boolean;
    body: CacheBody;
    headers: unknown;
    translatedResponse: unknown;
    model: string;
    provider?: string;
    apiKeyId?: string;
    usage?: UsageLike;
    log?: LoggerLike;
    /** semanticCacheParams() of the request as it was at the cache read. */
    cacheParams?: string | null;
    /** What this request cost in USD; a later hit reports it as the saving. */
    originalCostUsd?: number | null;
    /** Reversible PII vault minted tokens: a cached copy would replay unresolvable tokens. */
    piiTokensMinted?: boolean;
  },
  deps: SemanticCacheStoreDeps = DEFAULT_DEPS
): void {
  if (
    args.provider === "muse-code" ||
    args.piiTokensMinted ||
    !args.enabled ||
    !deps.isCacheableForWrite(args.body, args.headers) ||
    !isReusableAnswer(args.translatedResponse, deps) ||
    !deps.isSmallEnoughForSemanticCache(args.translatedResponse)
  ) {
    return;
  }
  const signature = deps.generateSignature(
    args.model,
    semanticCacheConversation(args.body, args.cacheParams),
    args.body.temperature,
    args.body.top_p,
    args.apiKeyId ?? undefined
  );
  const tokensSaved = args.usage?.prompt_tokens + args.usage?.completion_tokens || 0;
  deps.setCachedResponse(
    signature,
    args.model,
    args.translatedResponse,
    tokensSaved,
    undefined,
    args.originalCostUsd
  );
  args.log?.debug?.("CACHE", `Stored response for ${args.model} (${tokensSaved} tokens)`);

  if (args.translatedResponse && typeof args.translatedResponse === "object") {
    getSemanticCacheManager()
      .store({
        body: args.body as Record<string, unknown>,
        headers: args.headers,
        response: args.translatedResponse as Record<string, unknown>,
        model: args.model,
        provider:
          args.provider ||
          ((args.translatedResponse as Record<string, unknown>).provider as string) ||
          "",
        apiKeyId: args.apiKeyId,
        signature,
        tokensSaved,
        originalCostUsd: args.originalCostUsd ?? undefined,
      })
      .catch(() => {});
  }
}
