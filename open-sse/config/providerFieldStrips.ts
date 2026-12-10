// Fields that, when literally named in an upstream 400 body, are safe to strip and
// retry once (FCC NIM-style recovery). Mirrors the existing context_management 400
// fallback in base.ts, generalized to these OpenAI-compat / NIM reasoning fields.
// `context_management`: Claude Code sends it top-level; strict
// anthropic-compatible gateways 400 with "context_management: Extra inputs are not
// permitted". The dedicated base.ts fallback only fires when TRouteAI's own
// contextEditing feature is enabled, so a client-sent field passed through
// untouched when the feature is off — this generic strip covers that case.
export const KNOWN_OFFENDING_FIELDS: readonly string[] = [
  "reasoning_budget",
  "chat_template",
  "reasoning_content",
  "context_management",
  // GPT-5's Chat Completions-only output control. It can be present when a
  // routing rule substitutes a non-GPT OpenAI-compatible target (for example
  // Codex → GLM or Ollama Cloud), whose strict endpoint rejects it as an extra
  // field. Retrying without it is safe because it only changes output style.
  "verbosity",
  // A strict OpenAI-compatible upstream that does not implement reasoning_effort
  // rejects the top-level field with a 400. Retrying once without it falls back to
  // the model's default effort, which is strictly better than failing the request.
  "reasoning_effort",
  // Claude Code's telemetry object. paramSupport.ts already drops it for model ids that name
  // claude; this catches Claude-shaped gateways whose model id does not, and that answer 400
  // "diagnostics: Extra inputs are not permitted". It carries nothing the answer needs.
  "diagnostics",
];

/** Return the first known-offending field literally named in a 400 body, or null. */
export function findOffendingField(bodyText: string): string | null {
  if (typeof bodyText !== "string" || !bodyText) return null;
  for (const field of KNOWN_OFFENDING_FIELDS) {
    if (bodyText.includes(field)) return field;
  }
  return null;
}

/**
 * Regex to extract an unsupported parameter name from upstream 400 error text.
 * Matches:
 *   - "Unsupported parameter(s): thinking"
 *   - "Unsupported parameter: max_tokens"
 *   - "Unsupported parameter 'reasoning_budget'"
 */
export const UNSUPPORTED_PARAM_RE =
  /unsupported\s+parameter\w*(?:\s*\(s\))?[:\s]+["'`]?(\w+)["'`]?/i;

/**
 * Anthropic's wording for a retired sampling parameter:
 *   "`temperature` is deprecated for this model."
 * The name must be in backticks, so plain prose never matches.
 */
export const DEPRECATED_PARAM_RE = /`(\w+)`\s+is\s+deprecated\b/i;

// Removing one of these changes what is asked, not how, so auto-learn never strips them. The
// prototype names are refused too: they are not request fields, and a lookup of one on the body
// finds Object.prototype instead.
const NON_STRIPPABLE_PARAMS = new Set([
  "model",
  "messages",
  "input",
  "contents",
  "system",
  "stream",
  "__proto__",
  "constructor",
  "prototype",
]);

/**
 * Extract a single unsupported parameter name from a 400 error body,
 * or null if the error does not match a known pattern.
 */
export function detectUnsupportedParam(bodyText: string): string | null {
  if (typeof bodyText !== "string" || !bodyText) return null;
  const name =
    UNSUPPORTED_PARAM_RE.exec(bodyText)?.[1] ?? DEPRECATED_PARAM_RE.exec(bodyText)?.[1] ?? null;
  return name && !NON_STRIPPABLE_PARAMS.has(name.toLowerCase()) ? name : null;
}

/** Immutably drop request fields Groq rejects with a 400. */
export function stripGroqUnsupportedFields<T extends Record<string, unknown>>(body: T): T {
  if (!body || typeof body !== "object") return body;
  const next: Record<string, unknown> = { ...body };
  delete next.logprobs;
  delete next.logit_bias;
  delete next.top_logprobs;
  if (Array.isArray(next.messages)) {
    next.messages = next.messages.map((m) => {
      if (m && typeof m === "object" && "name" in m) {
        const { name: _name, ...rest } = m as Record<string, unknown>;
        return rest;
      }
      return m;
    });
  }
  return next as T;
}
