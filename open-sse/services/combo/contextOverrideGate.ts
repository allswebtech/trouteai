/**
 * Context-fit evaluation for combo routing's compatibility filter (comboStructure.ts:
 * hasKnownCompatibleContextLimit, getTargetCompatibilityFailures), kept in its own file.
 *
 * The known limit is a persisted per-model context override (operator-set or discovered),
 * else the catalog's context window, else its `maxInputTokens`. The catalog's
 * `maxInputTokens` is not a cap when a window is known: it can be a deliberately smaller
 * client-facing hint (set below the true window so coding agents compact early), and filtering
 * fallback targets by it drops capable providers for large prompts.
 */

import { getResolvedModelContextOverride } from "../../../src/lib/modelCapabilities";
import { isClearlyOverContextLimit } from "../../utils/contextOverflowError.ts";
import { parseModel } from "../model.ts";

/**
 * Longest-first so `-xhigh` is not eaten by `-high`. Mirrors
 * `stripKnownEffortSuffix` in modelCapabilities.ts, but that helper's array
 * order still matches `-high` first (`"…-xhigh".endsWith("-high")`).
 */
const EFFORT_SUFFIXES_LONGEST_FIRST = [
  "minimal",
  "medium",
  "xhigh",
  "none",
  "high",
  "max",
  "low",
] as const;

function stripTrailingEffortSuffix(modelId: string): string | null {
  const normalized = String(modelId || "").trim();
  if (!normalized) return null;
  const lowered = normalized.toLowerCase();
  for (const suffix of EFFORT_SUFFIXES_LONGEST_FIRST) {
    const token = `-${suffix}`;
    if (lowered.length > token.length && lowered.endsWith(token)) {
      return normalized.slice(0, -token.length);
    }
  }
  return null;
}

/**
 * Exact override first; if missing, inherit the base id after stripping a
 * trailing effort tier. Combo members are stored as
 * `provider/GLM-5.3-high` while `model_context_overrides` is keyed on
 * `GLM-5.3`. Dispatcher already strips the suffix; the compat filter did not.
 */
function lookupOverrideWithEffortInheritance(modelStr: string): number | null {
  const exact = getResolvedModelContextOverride(modelStr);
  if (exact != null) return exact;

  const parsed = parseModel(modelStr);
  const modelId = typeof parsed.model === "string" ? parsed.model.trim() : "";
  const base = stripTrailingEffortSuffix(modelId);
  if (!base || base === modelId) return null;

  if (parsed.provider) {
    return getResolvedModelContextOverride({ provider: parsed.provider, model: base });
  }
  return getResolvedModelContextOverride(base);
}

/**
 * Resolve a target's raw persisted `model_context_override` value (effort-suffix
 * inheritance included), or `null` when none is set.
 *
 * exposed so the combo compat-filter reorder step (comboStructure.ts)
 * can tell an operator-verified override apart from a catalog-advisory limit —
 * an override is a stronger trust signal than an unconfirmed catalog number,
 * so it must not be unconditionally outranked by one when the chars/4 estimate
 * that rejected it is itself known to overstate real usage
 * (measured a ~3.7x overestimate on a repetitive agent-session body).
 */
export function getModelContextOverrideValue(modelStr: string | undefined): number | null {
  if (!modelStr) return null;
  return lookupOverrideWithEffortInheritance(modelStr);
}

/**
 * Decide whether a target's known context limit accommodates the request: the same rule as
 * the hard gate (knownContextOverflow.ts), chatCore and the auto strategy. The known limit is
 * a persisted per-model override (effort-suffix inheritance included), else the catalog's
 * context window, else its `maxInputTokens`. A target is too small only when the estimated
 * input is clearly over that limit (CONTEXT_ESTIMATE_TOLERANCE); the requested output is not
 * added (the output cap is checked on its own, and providers that refuse input + max_tokens
 * above the window answer with an error the combo falls back on). A stricter filter here moved
 * long conversations to another model of the combo that the first one would have accepted.
 *
 * Returns `true` when the known limit accommodates the request, `false` when the input is
 * clearly over it, and `null` when no limit is known.
 */
export function evaluateContextLimit(
  capabilities: { maxInputTokens?: number | null; contextWindow?: number | null },
  // requiredContextTokens (input + requested output) is accepted from older callers, not used.
  requirements: { estimatedInputTokens: number; requiredContextTokens?: number },
  modelStr?: string
): boolean | null {
  const limit =
    (modelStr ? lookupOverrideWithEffortInheritance(modelStr) : null) ??
    capabilities.contextWindow ??
    capabilities.maxInputTokens ??
    null;
  if (typeof limit !== "number" || limit <= 0) return null;
  return !isClearlyOverContextLimit(requirements.estimatedInputTokens, limit);
}
