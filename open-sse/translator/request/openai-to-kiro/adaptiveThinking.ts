/**
 * Kiro/AWS CodeWhisperer only accepts the adaptive-thinking `additionalModelRequestFields`
 * envelope (`output_config.effort` + `thinking:{type:"adaptive"}` + `max_tokens`) for some
 * models, and checks the effort value against a per-model list. This table mirrors Kiro's live
 * `ListAvailableModels` → `additionalModelRequestFieldsSchema` (read 2026-11-10 with a real
 * account, every row also confirmed with a real request):
 *   - Claude 5.x and Opus 4.7 / 4.8: effort low | medium | high | xhigh | max
 *   - Opus 4.6 / Sonnet 4.6: low | medium | high | max (xhigh → 400 "does not have a value in
 *     the enumeration")
 *   - Sonnet 4.5 / Haiku 4.5 / Opus 4.5 and non-Claude models: no schema; the field gets 400
 *     "additionalModelRequestFields is not supported for this model", so they
 *     are left out.
 * The generic Anthropic-API capability table (`supportsReasoning()` in `@/lib/modelCapabilities`)
 * is not the right source here. Keep this in sync with Kiro's live schema.
 */
const KIRO_EFFORTS_ALL = ["low", "medium", "high", "xhigh", "max"] as const;
const KIRO_EFFORTS_NO_XHIGH = ["low", "medium", "high", "max"] as const;
const KIRO_ADAPTIVE_THINKING_EFFORTS: Record<string, readonly string[]> = {
  "claude-opus-5.5": KIRO_EFFORTS_ALL,
  "claude-sonnet-5.5": KIRO_EFFORTS_ALL,
  "claude-haiku-5.5": KIRO_EFFORTS_ALL,
  "claude-opus-5": KIRO_EFFORTS_ALL,
  "claude-sonnet-5": KIRO_EFFORTS_ALL,
  "claude-opus-4.8": KIRO_EFFORTS_ALL,
  "claude-opus-4.7": KIRO_EFFORTS_ALL,
  "claude-opus-4.6": KIRO_EFFORTS_NO_XHIGH,
  "claude-sonnet-4.6": KIRO_EFFORTS_NO_XHIGH,
};

export function supportsKiroAdaptiveThinking(normalizedModel: string): boolean {
  return Object.hasOwn(KIRO_ADAPTIVE_THINKING_EFFORTS, normalizedModel);
}

/**
 * The effort to send for `normalizedModel`, or "" when the model takes no effort field. A level
 * the model does not list falls back to the nearest one it has (xhigh → high on the 4.6 models).
 */
export function kiroEffortForModel(normalizedModel: string, effort: string): string {
  const allowed = KIRO_ADAPTIVE_THINKING_EFFORTS[normalizedModel];
  if (!allowed || !effort) return "";
  if (allowed.includes(effort)) return effort;
  if (effort === "xhigh" && allowed.includes("high")) return "high";
  return "";
}

/**
 * A model id Kiro cannot serve as asked: 404 `not_found_error`, as Anthropic's own API answers an
 * unknown model (Claude Code reports it as a model problem), with the id in the message. Nothing
 * has been sent upstream, so no account is at fault.
 */
export class KiroModelError extends Error {
  statusCode = 404;
  errorType = "not_found_error";
  constructor(model: string, reason: string) {
    super(`The model '${model}' was not found on Kiro: ${reason}`);
    this.name = "KiroModelError";
  }
}

const KIRO_UNSUPPORTED_AGENTIC_MESSAGE =
  "Kiro agentic aliases are not supported. The '-agentic' suffix did not change the upstream " +
  "request; select a real Kiro model instead.";
const KIRO_UNSUPPORTED_THINKING_MESSAGE =
  "this Kiro model does not support the '-thinking' alias. Use a model returned by Kiro's live " +
  "catalog with Thinking capability.";
const KIRO_REMOVED_AUTO_ALIAS_MESSAGE =
  "'auto-kiro' is not a real Kiro upstream model. Select a model returned by the live catalog.";

export function resolveKiroModelAlias(model: unknown): {
  upstream: string;
  thinking: boolean;
  /** Reasoning effort taken from a Claude `-low|-medium|-high|-xhigh|-max` id suffix. */
  effort: string;
} {
  // Kiro's model ids are lowercase (its live catalog and ours); a client may send MiniMax-M2.5 or
  // Claude-Sonnet-4-5, which Kiro would refuse as an unknown model.
  let upstream = String(model || "").toLowerCase();
  if (upstream.endsWith("-agentic")) {
    throw new KiroModelError(String(model), KIRO_UNSUPPORTED_AGENTIC_MESSAGE);
  }
  if (upstream === "auto-kiro") {
    throw new KiroModelError(String(model), KIRO_REMOVED_AUTO_ALIAS_MESSAGE);
  }

  // Catalog effort variants (e.g. claude-opus-5.5-high) are not real Kiro ids: strip the
  // suffix so Kiro gets the base model, and hand the level to the effort logic.
  let effort = "";
  const effortMatch = /^(claude-.+)-(xhigh|max|high|medium|low)$/i.exec(upstream);
  if (effortMatch) {
    upstream = effortMatch[1];
    effort = effortMatch[2].toLowerCase();
  }

  const thinking = upstream.endsWith("-thinking");
  if (thinking) upstream = upstream.slice(0, -"-thinking".length);
  // A dated Claude id (claude-haiku-4-5-20251001) names the same model as its base id, and Kiro
  // knows only the base. Claude ids only: another model's name can end in eight digits.
  if (/^claude-/i.test(upstream)) upstream = upstream.replace(/-\d{8}$/, "");
  upstream = upstream.replace(/^(claude-(?:opus|sonnet|haiku|3-\d+)-\d+)-(\d{1,2})$/, "$1.$2");

  if (thinking && !supportsKiroAdaptiveThinking(upstream)) {
    throw new KiroModelError(String(model || ""), KIRO_UNSUPPORTED_THINKING_MESSAGE);
  }
  return { upstream, thinking, effort };
}
