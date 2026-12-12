/**
 * Kiro's credits, read from its `meteringEvent` frames
 * (`{ unit: "credit", usage: <number> }`, also nested as `{ meteringEvent: {...} }`).
 *
 * The credits of one answer are summed for the answer's log line only. They are not
 * a cost: Kiro's cost is priced per token from its pricing rows, and the credits
 * never go into the usage, the usage history or a client's answer.
 *
 * Reading is best effort: a malformed frame adds nothing and never fails the answer.
 */

/**
 * Add the credits of one `meteringEvent` payload to the answer's running total. A frame
 * without a unit counts as credits; a frame in another unit, or that is not a finite,
 * non-negative figure, leaves the total as it was.
 */
export function addKiroCredits(total: number | undefined, event: unknown): number | undefined {
  const payload = event as { usage?: unknown; unit?: unknown; meteringEvent?: unknown } | null;
  if (payload?.meteringEvent) return addKiroCredits(total, payload.meteringEvent);
  if (
    !payload ||
    (payload.unit !== undefined && payload.unit !== "credit") ||
    typeof payload.usage !== "number" ||
    !Number.isFinite(payload.usage) ||
    payload.usage < 0
  ) {
    return total;
  }
  return (total ?? 0) + payload.usage;
}
