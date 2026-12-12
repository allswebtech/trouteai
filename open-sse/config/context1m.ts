/**
 * Model eligibility for the `context-1m-2025-08-07` long-context `anthropic-beta`.
 *
 * Only a subset of Claude models qualify for the 1M-context beta. Forwarding the
 * beta to a non-qualifying model (e.g. claude-haiku-4-5-20251001) is a hard 400
 * from the Messages API: "long context beta is not yet available for this
 * subscription". A client can negotiate the beta for one member of a combo and
 * have the SAME request re-routed (combo/fallback) to a less capable sibling, so
 * beta forwarding must be gated on the RESOLVED target model — never blind.
 *
 * Neutral module (no imports) so both `anthropicHeaders.ts` (the merge path) and
 * `claudeCodeCompatible.ts` (the `[1m]`-suffix path) share one source of truth
 * without importing each other.
 */
export const CONTEXT_1M_SUPPORTED_MODELS = [
  "claude-fable-5",
  "claude-sonnet-5",
  "claude-sonnet-5-5",
  "claude-sonnet-4-6",
  "claude-opus-4-8",
  "claude-opus-4-7",
  "claude-opus-4-6",
] as const;

/**
 * True when the (resolved upstream) model qualifies for the long-context beta.
 * Normalizes case, drops a provider prefix (`claude/`), reads a dotted version as a dashed
 * one (`claude-sonnet-4.6` is `claude-sonnet-4-6`) and strips a trailing dated alias
 * (`-20251001`), so every spelling of a model id matches. A newer version does not match an
 * older one (`claude-fable-5-2` is not `claude-fable-5`).
 */
export function modelSupportsContext1mBeta(model: string | null | undefined): boolean {
  const normalizedModel = String(model || "")
    .trim()
    .toLowerCase()
    .replace(/^.*\//, "")
    .replace(/(\d)\.(\d)/g, "$1-$2")
    .replace(/-\d{8}$/, "");

  return CONTEXT_1M_SUPPORTED_MODELS.some(
    (supported) =>
      normalizedModel === supported ||
      (normalizedModel.startsWith(`${supported}-`) &&
        !/^\d/.test(normalizedModel.slice(supported.length + 1)))
  );
}
