/**
 * Responses clients (Codex) read `input_tokens` as the size of the whole context. Our Chat usage of
 * a Claude answer leaves cache writes out of `prompt_tokens` (Anthropic pads short prompts up to the
 * cache minimum, which would inflate billing) and says so with
 * `prompt_tokens_details.cache_creation_in_prompt: false`. At the Responses boundary only, those
 * writes are added back to `input_tokens` and `total_tokens`, and named as a cache write inside the
 * prompt total (`input_tokens_details.cache_creation_input_tokens`, the spelling the usage
 * extractors read that way). Without the marker nothing changes. The marker itself never reaches
 * the client, so a second pass cannot add the writes twice.
 */

type Rec = Record<string, unknown>;

function rec(value: unknown): Rec | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : null;
}

/** Cache-write tokens a Chat usage marks as left out of its prompt total, else 0. */
export function excludedCacheWriteTokens(chatUsage: unknown): number {
  const u = rec(chatUsage);
  if (!u) return 0;
  for (const details of [rec(u.prompt_tokens_details), rec(u.input_tokens_details)]) {
    if (!details || details.cache_creation_in_prompt !== false) continue;
    const creation = details.cache_creation_tokens;
    if (typeof creation === "number" && Number.isFinite(creation) && creation > 0) return creation;
  }
  return 0;
}

/** A Responses usage with the writes `chatUsage` left out of its prompt added back. */
export function normalizeResponsesContextUsage<T extends Rec>(
  responsesUsage: T,
  chatUsage: unknown
): T {
  const creation = excludedCacheWriteTokens(chatUsage);
  const input = responsesUsage.input_tokens;
  if (creation <= 0 || typeof input !== "number" || !Number.isFinite(input)) return responsesUsage;
  const output =
    typeof responsesUsage.output_tokens === "number" ? responsesUsage.output_tokens : 0;
  const total =
    typeof responsesUsage.total_tokens === "number" && Number.isFinite(responsesUsage.total_tokens)
      ? responsesUsage.total_tokens
      : input + output;
  return {
    ...responsesUsage,
    input_tokens: input + creation,
    total_tokens: total + creation,
    input_tokens_details: {
      ...(rec(responsesUsage.input_tokens_details) ?? {}),
      cache_creation_input_tokens: creation,
    },
  };
}
