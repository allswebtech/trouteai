/**
 * chatCore cache-usage log meta helpers.
 *
 * Pure helpers extracted from chatCore: coerce an unknown to a positive number, derive cache
 * read/creation token counts from a usage object (handling both top-level and prompt_tokens_details
 * shapes), and attach an `_trouteai` meta blob to a log payload. Side-effect-free.
 */

export function toPositiveNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** The first positive value, else 0: a compatibility field's 0 must not hide the real count. */
function firstPositive(...values: unknown[]): number {
  for (const value of values) {
    const n = toPositiveNumber(value);
    if (n > 0) return n;
  }
  return 0;
}

// A key that is there with the value `undefined` (or null) was not reported: the usage
// extractors create such keys when the provider sent nothing, so test the value, not the key.
function isReported(value: unknown): boolean {
  return value !== undefined && value !== null;
}

export function buildCacheUsageLogMeta(usage: Record<string, unknown> | null | undefined) {
  if (!usage || typeof usage !== "object") return null;
  const promptTokenDetails =
    usage.prompt_tokens_details && typeof usage.prompt_tokens_details === "object"
      ? (usage.prompt_tokens_details as Record<string, unknown>)
      : undefined;
  const hasCacheFields =
    isReported(usage.cache_read_input_tokens) ||
    isReported(usage.cached_tokens) ||
    isReported(usage.cache_creation_input_tokens) ||
    // `cache_write_tokens`: the cache-write spelling of OpenRouter-style gateways.
    isReported(usage.cache_write_tokens) ||
    (!!promptTokenDetails &&
      (isReported(promptTokenDetails.cached_tokens) ||
        isReported(promptTokenDetails.cache_creation_tokens) ||
        isReported(promptTokenDetails.cache_creation_input_tokens) ||
        isReported(promptTokenDetails.cache_write_tokens)));
  if (!hasCacheFields) return null;
  const cacheReadTokens = firstPositive(
    usage.cache_read_input_tokens,
    usage.cached_tokens,
    promptTokenDetails?.cached_tokens
  );
  const cacheCreationTokens = firstPositive(
    usage.cache_creation_input_tokens,
    promptTokenDetails?.cache_creation_tokens,
    promptTokenDetails?.cache_creation_input_tokens,
    promptTokenDetails?.cache_write_tokens,
    usage.cache_write_tokens
  );
  return {
    cacheReadTokens,
    cacheCreationTokens,
  };
}

export function attachLogMeta(
  payload: Record<string, unknown> | null | undefined,
  meta: Record<string, unknown> | null | undefined
) {
  if (!meta || typeof meta !== "object") return payload;
  const compactMeta = Object.fromEntries(
    Object.entries(meta).filter(([, value]) => value !== null && value !== undefined)
  );
  if (Object.keys(compactMeta).length === 0) return payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { _trouteai: compactMeta, _payload: payload ?? null };
  }
  const existing =
    payload._trouteai && typeof payload._trouteai === "object" && !Array.isArray(payload._trouteai)
      ? payload._trouteai
      : {};
  return {
    ...payload,
    _trouteai: {
      ...existing,
      ...compactMeta,
    },
  };
}
