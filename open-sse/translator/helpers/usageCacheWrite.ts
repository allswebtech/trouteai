// Whether an OpenAI-shaped usage counts its prompt-cache write inside prompt_tokens.
//
// OpenAI's prompt_tokens holds every prompt-side token, so a cache write reported in
// prompt_tokens_details.cache_creation_tokens is part of it. The usage made from a Claude answer
// leaves the write out of prompt_tokens (Anthropic pads a short prompt's cache write up to its
// minimum, which would inflate the prompt count) and says so with `cache_creation_in_prompt:
// false`. A step back to Claude must then not take the write off again, or input_tokens comes out
// too low (often 0) on a Claude -> OpenAI -> Claude round trip.

/** False only when the usage says its cache_creation_tokens are not part of prompt_tokens. */
export function cacheCreationInPrompt(usage: Record<string, unknown>): boolean {
  for (const key of ["prompt_tokens_details", "input_tokens_details"]) {
    const details = usage[key];
    if (details && typeof details === "object" && !Array.isArray(details)) {
      const flag = (details as Record<string, unknown>).cache_creation_in_prompt;
      if (typeof flag === "boolean") return flag;
    }
  }
  return true;
}
