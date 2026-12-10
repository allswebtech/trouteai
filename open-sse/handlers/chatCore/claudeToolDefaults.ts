// Claude (Anthropic Messages) tool-definition normalization for outbound requests.

type UnknownRecord = Record<string, unknown>;

/**
 * Claude's tool schema requires every tool to carry an explicit `type` discriminator
 * (e.g. "custom", "computer_20241022", "bash_20241022"). Anthropic's own API infers
 * "custom" when it's omitted, but strict Anthropic-compatible gateways (e.g. MiniMax)
 * enforce the documented schema and reject payloads whose tools lack `type` with
 * HTTP 400. Default a missing `type` to "custom" so legacy Claude-format tool
 * definitions survive strict gateways, while leaving any tool that already declares a
 * type (incl. built-in tool types) untouched.
 *
 * A `type` that is null, an empty string or an explicit undefined counts as missing.
 *
 * Non-array input is returned unchanged; defaulted entries are new objects so the
 * caller's original tool objects are not mutated. Non-object array entries (null,
 * primitives, arrays) are passed through untouched rather than wrapped — spreading
 * a primitive would fabricate a garbage tool (e.g. `{ type: "custom", '0': 'h' }`).
 */
export function defaultClaudeToolType(tools: unknown): unknown {
  if (!Array.isArray(tools)) return tools;
  return tools.map((tool) => {
    if (tool && typeof tool === "object" && !Array.isArray(tool)) {
      // `type` goes after the spread: a tool's own `type: null | "" | undefined` must not win.
      return (tool as UnknownRecord).type ? tool : { ...(tool as UnknownRecord), type: "custom" };
    }
    return tool;
  });
}

/**
 * The inverse of {@link defaultClaudeToolType}: some Claude-wire-compatible gateways
 * (DeepSeek's Anthropic endpoint, agentrouter) reject a tool whose `type` is the
 * explicit `"custom"` discriminator with HTTP 400 — they only accept custom tools
 * when the field is absent. Drop a `type: "custom"` so those gateways take the tool,
 * while leaving built-in tool types (computer_*, bash_*, web_search_*, …) untouched.
 *
 * Non-array input and non-object entries are returned unchanged; a stripped entry is a
 * new object so the caller's original tool is not mutated.
 */
export function stripClaudeCustomToolType(tools: unknown): unknown {
  if (!Array.isArray(tools)) return tools;
  return tools.map((tool) => {
    if (tool && typeof tool === "object" && !Array.isArray(tool)) {
      const rec = tool as UnknownRecord;
      if (rec.type === "custom") {
        const { type: _type, ...rest } = rec;
        return rest;
      }
    }
    return tool;
  });
}

// Providers on the Claude wire format whose endpoint rejects an explicit
// `type: "custom"` tool discriminator (it must be omitted for a custom tool).
const CLAUDE_CUSTOM_TYPE_REJECTING_PROVIDERS = new Set<string>(["agentrouter", "deepseek"]);

/**
 * Normalize a Claude tool array for the resolved dispatch target: strip the explicit
 * `"custom"` type for gateways that reject it, otherwise default a missing type to
 * `"custom"` (what Anthropic's own API infers and strict gateways like MiniMax require).
 */
export function normalizeClaudeToolsForDispatch(
  tools: unknown,
  provider: string | null | undefined
): unknown {
  if (provider && CLAUDE_CUSTOM_TYPE_REJECTING_PROVIDERS.has(provider)) {
    return stripClaudeCustomToolType(tools);
  }
  return defaultClaudeToolType(tools);
}
