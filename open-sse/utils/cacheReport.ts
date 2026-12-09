/**
 * What an upstream said about its prompt cache, kept apart from what it did not say.
 *
 * An upstream that reports its cache (the two Anthropic fields, `cached_tokens` in the usage of an
 * OpenAI-form answer, DeepSeek's `prompt_cache_hit_tokens`) gives numbers, and a 0 among them is a
 * fact. An upstream that reports nothing gives no number at all, so the answer a client gets must
 * not carry a 0 for it: the Messages API's own form for "not known" is `null`.
 */

type Rec = Record<string, unknown>;

export const CACHE_HEADER = "x-trouteai-prompt-cache";

export type CacheHeaderValue = "reported" | "not-reported" | "at-end";

function rec(value: unknown): Rec {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : {};
}

function num(...values: unknown[]): number | null {
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v;
  }
  return null;
}

/**
 * The first positive figure, else the first reported one (a 0), else null. Compatibility fields
 * can carry a 0 next to the field that holds the real count; the positive one is the fact.
 */
function firstPositiveOrReported(...values: unknown[]): number | null {
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  }
  return num(...values);
}

/**
 * A cache write reported inside the token details: `cache_creation_tokens`, or the
 * `cache_creation_input_tokens` / `cache_write_tokens` spellings some OpenAI-compatible gateways
 * use there. Prompt details before input details; undefined when neither has one.
 */
export function nestedCacheCreationTokens(usage: unknown): number | undefined {
  const u = rec(usage);
  const prompt = rec(u.prompt_tokens_details);
  const input = rec(u.input_tokens_details);
  // A 0 in one spelling must not hide the real count in another.
  const found = firstPositiveOrReported(
    prompt.cache_creation_tokens,
    input.cache_creation_tokens,
    prompt.cache_creation_input_tokens,
    input.cache_creation_input_tokens,
    prompt.cache_write_tokens,
    input.cache_write_tokens
  );
  return found === null ? undefined : found;
}

/**
 * Only the `cache_creation_input_tokens` spelling inside the token details, or the
 * `cache_write_tokens` alias (inside the details or at the top level) that OpenRouter-style
 * gateways send. OpenAI-compatible
 * gateways that use it count those tokens inside the prompt total, as OpenAI counts cached ones.
 * The usage extractors read this one and not `cache_creation_tokens`: our own Claude-to-OpenAI
 * usage writes that field with the write left out of the prompt total.
 */
export function nestedCacheCreationInputTokens(usage: unknown): number | undefined {
  const u = rec(usage);
  const found = num(
    rec(u.prompt_tokens_details).cache_creation_input_tokens,
    rec(u.input_tokens_details).cache_creation_input_tokens,
    rec(u.prompt_tokens_details).cache_write_tokens,
    rec(u.input_tokens_details).cache_write_tokens,
    u.cache_write_tokens
  );
  return found === null ? undefined : found;
}

/** The cache figures of one usage object; a field is `null` when the upstream did not give it. */
export function readCacheFigures(usage: unknown): { read: number | null; creation: number | null } {
  const u = rec(usage);
  const prompt = rec(u.prompt_tokens_details);
  const input = rec(u.input_tokens_details);
  const read = firstPositiveOrReported(
    prompt.cached_tokens,
    input.cached_tokens,
    u.cache_read_input_tokens,
    u.cached_tokens,
    u.prompt_cache_hit_tokens
  );
  const creation = firstPositiveOrReported(
    nestedCacheCreationTokens(u),
    u.cache_creation_input_tokens,
    u.cache_write_tokens
  );
  return { read, creation };
}

/** True when the upstream reported anything about its cache, even a 0. */
export function cacheFiguresReported(usage: unknown): boolean {
  const f = readCacheFigures(usage);
  return f.read !== null || f.creation !== null;
}

/**
 * The value of the gateway's own header. A streamed answer starts before its usage is known, so
 * it says `at-end`: the final usage event carries the figures, `null` where nothing was reported.
 */
export function cacheHeaderValue(usage: unknown, streaming = false): CacheHeaderValue {
  if (streaming) return "at-end";
  return cacheFiguresReported(usage) ? "reported" : "not-reported";
}

/**
 * The two Anthropic cache fields for a client in that form. When the upstream reported either
 * one, a missing partner is a real 0 (a provider that says what it read says it wrote nothing
 * when it leaves that out); when it reported neither, both are `null`.
 */
export function claudeCacheFields(usage: unknown): {
  cache_creation_input_tokens: number | null;
  cache_read_input_tokens: number | null;
} {
  const f = readCacheFigures(usage);
  if (f.read === null && f.creation === null) {
    return { cache_creation_input_tokens: null, cache_read_input_tokens: null };
  }
  return { cache_creation_input_tokens: f.creation ?? 0, cache_read_input_tokens: f.read ?? 0 };
}
