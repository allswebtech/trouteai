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
 * thinking (`thinking.type === "enabled"`) the same way. A few property reads, no regex and no
 * serialisation.
 */
export function requestWantsHighReasoning(body: unknown): boolean {
  const b = asRecord(body);
  if (!b) return false;
  if (effortIsHigh(b.reasoning_effort)) return true;
  if (effortIsHigh(asRecord(b.reasoning)?.effort)) return true;
  if (effortIsHigh(asRecord(b.output_config)?.effort)) return true;
  return asRecord(b.thinking)?.type === "enabled";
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
