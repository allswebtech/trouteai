/**
 * The body the PII settings card sends to POST /api/settings/pii/test: only the fields that
 * endpoint takes. Its schema is strict, so any other field of the draft (its name) would make
 * every test answer 400.
 */
export function piiPatternTestBody(
  draft: { type: "regex" | "wildcard"; pattern: string; flags?: string },
  sampleText: string
) {
  return { type: draft.type, pattern: draft.pattern, flags: draft.flags, sampleText };
}
