/**
 * Cache-hit token normalization — shared by chat-completions and Responses API
 * usage sanitizers.
 *
 * Several providers report a prompt-cache-hit count using a flat, non-standard
 * field instead of the OpenAI-style nested `*_tokens_details.cached_tokens`
 * shape. Without this mapping, clients (Cline / Cursor / Claude Code / any
 * OpenAI-SDK consumer) never see the real cache-hit count.
 *
 * - DeepSeek native API: flat `prompt_cache_hit_tokens`.
 * - MiniMax / Bedrock etc.: flat `cache_read_input_tokens`.
 */

type JsonRecord = Record<string, unknown>;

/**
 * Chat Completions shape: writes into `sanitized.prompt_tokens_details.cached_tokens`.
 * `usageRecord` is the raw (pre-whitelist) usage object; `sanitized` is the
 * whitelisted usage object being built. Only when the details have no figure (a reported 0 is
 * a fact and stays), and only a count that fits in the prompt count (a larger one means that
 * field does not count the prompt the same way).
 */
export function applyCacheHitTokensToUsage(usageRecord: JsonRecord, sanitized: JsonRecord): void {
  const details = isRecord(sanitized.prompt_tokens_details) ? sanitized.prompt_tokens_details : null;
  if (details && details.cached_tokens !== undefined) return;
  const prompt =
    typeof sanitized.prompt_tokens === "number" && Number.isFinite(sanitized.prompt_tokens)
      ? sanitized.prompt_tokens
      : undefined;
  for (const value of [usageRecord.prompt_cache_hit_tokens, usageRecord.cache_read_input_tokens]) {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) continue;
    if (prompt === undefined || value > prompt) continue;
    sanitized.prompt_tokens_details = { ...(details || {}), cached_tokens: value };
    return;
  }
}

function isRecord(value: unknown): value is JsonRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * Responses API shape: writes into `normalized.input_tokens_details.cached_tokens`.
 * `toRecordFn` is injected to reuse the caller's `toRecord()` helper.
 */
export function applyCacheHitTokensToResponsesUsage(
  normalized: JsonRecord,
  toRecordFn: (value: unknown) => JsonRecord | null
): void {
  if (
    normalized.prompt_cache_hit_tokens !== undefined &&
    !toRecordFn(normalized.input_tokens_details)?.cached_tokens
  ) {
    normalized.input_tokens_details = {
      ...(toRecordFn(normalized.input_tokens_details) || {}),
      cached_tokens: normalized.prompt_cache_hit_tokens,
    };
  }

  if (
    normalized.cache_read_input_tokens !== undefined &&
    normalized.cache_read_input_tokens !== 0 &&
    !toRecordFn(normalized.input_tokens_details)?.cached_tokens
  ) {
    normalized.input_tokens_details = {
      ...(toRecordFn(normalized.input_tokens_details) || {}),
      cached_tokens: normalized.cache_read_input_tokens,
    };
  }
}
