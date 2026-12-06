/**
 * Signature Cache
 *
 * Counters of the thinking-signature cache for the health page (GET /api/rate-limits).
 * Nothing learns signatures into the layers, so they stay empty; the defaults are counted.
 */

const layers = {
  tool: new Map<string, Set<string>>(), // e.g. "cursor" → Set of signature patterns
  family: new Map<string, Set<string>>(), // e.g. "claude-sonnet" → Set of signature patterns
  session: new Map<string, Set<string>>(), // e.g. sessionId → Set of signature patterns
};

// Known default signatures
const DEFAULT_SIGNATURES = [
  "<antThinking>",
  "</antThinking>",
  "<thinking>",
  "</thinking>",
  "<internal_thought>",
  "</internal_thought>",
];

/**
 * Get cache stats (for dashboard)
 */
export function getCacheStats() {
  return {
    tool: {
      entries: layers.tool.size,
      patterns: Array.from(layers.tool.values()).reduce((sum, s) => sum + s.size, 0),
    },
    family: {
      entries: layers.family.size,
      patterns: Array.from(layers.family.values()).reduce((sum, s) => sum + s.size, 0),
    },
    session: {
      entries: layers.session.size,
      patterns: Array.from(layers.session.values()).reduce((sum, s) => sum + s.size, 0),
    },
    defaultCount: DEFAULT_SIGNATURES.length,
  };
}
