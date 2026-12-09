/**
 * The `input_tokens_details` of a Responses usage built from a streamed Chat usage: the cache read
 * and the cache write, so a write is not lost on the way to a Responses client.
 *
 * The write keeps the meaning of the spelling it came in, as the non-streamed conversion does by
 * copying the details: a write counted inside the prompt total (`cache_creation_input_tokens` or
 * the `cache_write_tokens` alias) stays `cache_creation_input_tokens`; a write left out of it
 * (`cache_creation_tokens`, or the top-level `cache_creation_input_tokens` of our Claude-to-OpenAI
 * usage) stays `cache_creation_tokens`. A write marked with `cache_creation_in_prompt: false` is
 * left to `normalizeResponsesContextUsage`, which adds it to `input_tokens` and names it there, so
 * it is never written twice.
 */
import { excludedCacheWriteTokens } from "./normalizeResponsesContextUsage.ts";

type Rec = Record<string, unknown>;

function rec(value: unknown): Rec {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : {};
}

/** The first positive finite number; a 0 in one spelling must not hide a count in another. */
function firstPositive(...values: unknown[]): number | undefined {
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  }
  return undefined;
}

export function resolveResponsesCacheUsageDetails(usage: unknown): Rec | undefined {
  const u = rec(usage);
  const input = rec(u.input_tokens_details);
  const prompt = rec(u.prompt_tokens_details);
  const details: Rec = {};

  const cached = firstPositive(input.cached_tokens, prompt.cached_tokens);
  if (cached !== undefined) details.cached_tokens = cached;

  if (excludedCacheWriteTokens(u) <= 0) {
    const insidePrompt = firstPositive(
      prompt.cache_creation_input_tokens,
      input.cache_creation_input_tokens,
      prompt.cache_write_tokens,
      input.cache_write_tokens,
      u.cache_write_tokens
    );
    if (insidePrompt !== undefined) {
      details.cache_creation_input_tokens = insidePrompt;
    } else {
      const outsidePrompt = firstPositive(
        prompt.cache_creation_tokens,
        input.cache_creation_tokens,
        u.cache_creation_input_tokens
      );
      if (outsidePrompt !== undefined) details.cache_creation_tokens = outsidePrompt;
    }
  }

  return Object.keys(details).length > 0 ? details : undefined;
}
