// A high-effort reasoning turn can spend a long time thinking before the upstream sends its
// first response header, so a normal start timeout would cut it off with a 504. Both start
// timers use this one helper: the executor's own fetch-start timer (BaseExecutor) and the outer
// upstream-start timer in chatCore. Raising only one of them changes nothing, because the
// shorter timer still aborts the request first.

// The floor for time-to-first-byte on a high-effort reasoning request. It only ever raises a
// timeout, never lowers one.
export const REASONING_START_TIMEOUT_MS = 180_000;

const HIGH_REASONING_EFFORTS = new Set(["high", "xhigh", "max"]);

function effortIsHigh(value: unknown): boolean {
  return typeof value === "string" && HIGH_REASONING_EFFORTS.has(value.toLowerCase());
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Does this request ask for high-effort reasoning (and therefore a possibly slow first byte)?
 * Reads the effort from every carrier TRouteAI sends: top-level `reasoning_effort`, OpenAI
 * Responses `reasoning.effort`, Anthropic `output_config.effort`, and treats Claude extended
 * thinking (`thinking.type === "enabled"`) the same way. Claude adaptive thinking
 * (`thinking.type === "adaptive"`) with no explicit effort runs at the model's default effort,
 * which is high, so it counts too; an explicit lower effort keeps the normal timeout. A few
 * property reads, no regex and no serialisation.
 */
export function requestWantsHighReasoning(body: unknown): boolean {
  const b = asRecord(body);
  if (!b) return false;
  const topEffort = b.reasoning_effort;
  const responsesEffort = asRecord(b.reasoning)?.effort;
  const claudeEffort = asRecord(b.output_config)?.effort;
  if (effortIsHigh(topEffort) || effortIsHigh(responsesEffort) || effortIsHigh(claudeEffort)) {
    return true;
  }
  const thinkingType = asRecord(b.thinking)?.type;
  if (thinkingType === "enabled") return true;
  return (
    thinkingType === "adaptive" &&
    topEffort == null &&
    responsesEffort == null &&
    claudeEffort == null
  );
}

/**
 * The start timeout to use: `timeoutMs` raised to the reasoning floor for a high-effort
 * request. A disabled timeout (0 or less) stays disabled and a larger one is kept.
 */
export function raiseStartTimeoutForReasoning(timeoutMs: number, highReasoning: boolean): number {
  if (highReasoning && timeoutMs > 0 && timeoutMs < REASONING_START_TIMEOUT_MS) {
    return REASONING_START_TIMEOUT_MS;
  }
  return timeoutMs;
}
