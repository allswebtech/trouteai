import { nestedCacheCreationInputTokens, readCacheFigures } from "../utils/cacheReport.ts";

/**
 * A cache write an OpenAI-compatible gateway reports inside the token details, as the cache-write
 * field; no key when not reported. The top-level field stays out of this branch as before: our own
 * Claude-to-OpenAI usage puts it there with the write left out of prompt_tokens.
 */
function nestedCacheWriteField(usage: Record<string, unknown>) {
  const write = nestedCacheCreationInputTokens(usage);
  return write === undefined ? {} : { cache_creation_input_tokens: write };
}

/**
 * Extract usage from non-streaming response body
 * Handles different provider response formats
 */
export function extractUsageFromResponse(responseBody, provider) {
  if (!responseBody || typeof responseBody !== "object") return null;
  const providerId = typeof provider === "string" ? provider.toLowerCase() : "";
  const isClaudeProvider =
    providerId === "claude" ||
    providerId === "anthropic" ||
    providerId.startsWith("anthropic-compatible");

  // OpenAI format (has prompt_tokens / completion_tokens)
  if (
    responseBody.usage &&
    typeof responseBody.usage === "object" &&
    responseBody.usage.prompt_tokens !== undefined
  ) {
    return {
      prompt_tokens: responseBody.usage.prompt_tokens || 0,
      completion_tokens: responseBody.usage.completion_tokens || 0,
      // The nested OpenAI field, or a flat one: DeepSeek's prompt_cache_hit_tokens, MiniMax's
      // cache_read_input_tokens. A 0 in one spelling does not hide the count in another.
      cached_tokens: readCacheFigures(responseBody.usage).read ?? undefined,
      ...nestedCacheWriteField(responseBody.usage),
      reasoning_tokens:
        responseBody.usage.completion_tokens_details?.reasoning_tokens ??
        responseBody.usage.output_tokens_details?.reasoning_tokens ??
        responseBody.usage.reasoning_tokens,
      // xAI's exact provider-reported cost. Only set the key when present so non-xAI OpenAI-shaped usage
      // (Codex, DeepSeek, etc.) is unaffected. Ticks → USD conversion happens in
      // costCalculator.ts, not here.
      ...(typeof responseBody.usage.cost_in_usd_ticks === "number" &&
      Number.isFinite(responseBody.usage.cost_in_usd_ticks) &&
      responseBody.usage.cost_in_usd_ticks >= 0
        ? { cost_in_usd_ticks: responseBody.usage.cost_in_usd_ticks }
        : {}),
    };
  }

  // Claude format
  if (
    isClaudeProvider &&
    responseBody.usage &&
    typeof responseBody.usage === "object" &&
    (responseBody.usage.input_tokens !== undefined ||
      responseBody.usage.output_tokens !== undefined)
  ) {
    const inputTokens = responseBody.usage.input_tokens || 0;
    const cacheRead = responseBody.usage.cache_read_input_tokens || 0;
    const cacheCreation = responseBody.usage.cache_creation_input_tokens || 0;

    // Total prompt tokens = input + cache_read + cache_creation (per Claude API docs)
    const promptTokens = inputTokens + cacheRead + cacheCreation;

    return {
      prompt_tokens: promptTokens,
      completion_tokens: responseBody.usage.output_tokens || 0,
      cache_read_input_tokens: cacheRead,
      cache_creation_input_tokens: cacheCreation,
    };
  }

  // OpenAI Responses API format (input_tokens / output_tokens)
  const responsesUsage = responseBody.response?.usage || responseBody.usage;
  if (
    responsesUsage &&
    typeof responsesUsage === "object" &&
    (responsesUsage.input_tokens !== undefined || responsesUsage.output_tokens !== undefined)
  ) {
    return {
      prompt_tokens: responsesUsage.input_tokens || 0,
      completion_tokens: responsesUsage.output_tokens || 0,
      cache_read_input_tokens: responsesUsage.cache_read_input_tokens,
      cached_tokens:
        responsesUsage.input_tokens_details?.cached_tokens ??
        responsesUsage.prompt_tokens_details?.cached_tokens ??
        responsesUsage.cache_read_input_tokens,
      cache_creation_input_tokens:
        responsesUsage.cache_creation_input_tokens ??
        nestedCacheCreationInputTokens(responsesUsage),
      reasoning_tokens:
        responsesUsage.output_tokens_details?.reasoning_tokens ??
        responsesUsage.completion_tokens_details?.reasoning_tokens ??
        responsesUsage.reasoning_tokens,
    };
  }

  // Gemini format
  if (responseBody.usageMetadata && typeof responseBody.usageMetadata === "object") {
    const promptTokens = responseBody.usageMetadata.promptTokenCount || 0;
    // Context-cache reads are a part of the prompt count, as in the streamed path; a figure
    // that is not a count or is larger than the prompt is left out rather than priced.
    const cached = responseBody.usageMetadata.cachedContentTokenCount;
    const validCached =
      typeof cached === "number" &&
      Number.isFinite(cached) &&
      cached >= 0 &&
      cached <= promptTokens;
    return {
      prompt_tokens: promptTokens,
      completion_tokens: responseBody.usageMetadata.candidatesTokenCount || 0,
      ...(validCached ? { cached_tokens: cached } : {}),
      reasoning_tokens: responseBody.usageMetadata.thoughtsTokenCount,
    };
  }

  return null;
}
