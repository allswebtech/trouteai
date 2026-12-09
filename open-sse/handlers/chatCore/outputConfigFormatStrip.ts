// Claude passthrough: `output_config.format` (structured output / json_schema) for
// Claude-compatible third-party endpoints.

/** The first-party Anthropic providers, which support structured output. */
export const FIRST_PARTY_ANTHROPIC_PROVIDERS: ReadonlySet<string> = new Set([
  "claude",
  "anthropic",
]);

/**
 * Third-party Claude endpoints (MiniMax, DeepSeek through aggregators, ...) refuse
 * `output_config.format` with a 400, and Claude Code sends it on every session-title request.
 * Remove it for them; `claude` (subscription) and `anthropic` (API key) keep it. `effort` stays,
 * and an `output_config` left empty is removed.
 *
 * Copy-on-write: the body is a shallow copy of the caller's, which a combo sends again to its
 * next step, so the caller's `output_config` object is never changed.
 */
export function stripOutputConfigFormatForCompat(
  body: Record<string, unknown>,
  provider: string | null | undefined
): void {
  if (provider && FIRST_PARTY_ANTHROPIC_PROVIDERS.has(provider)) return;
  const oc = body.output_config;
  if (!oc || typeof oc !== "object" || Array.isArray(oc)) return;
  if (!Object.hasOwn(oc, "format")) return;
  const { format: _format, ...rest } = oc as Record<string, unknown>;
  if (Object.keys(rest).length === 0) delete body.output_config;
  else body.output_config = rest;
}
