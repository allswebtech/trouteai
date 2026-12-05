// Waits a request names for an upstream task (timeout_ms, poll_interval_ms and the like) stay
// inside fixed bounds. A timer above 2^31-1 ms fires at once, so an unbounded interval became a
// tight loop of requests to the upstream, and an unbounded timeout held the request open for ever.
// The same bounds as the KIE task poll (open-sse/executors/kie.ts).
export const POLL_TIMEOUT_MS_MAX = 30 * 60_000;
export const POLL_INTERVAL_MS_MIN = 250;
export const POLL_INTERVAL_MS_MAX = 30_000;

// Written as comparisons against the constants (not Math.min/Math.max), so that the bound is
// an upper-bound check that static analysis (CodeQL js/resource-exhaustion) recognises.
export function boundPollTimeoutMs(ms: number): number {
  if (Number.isNaN(ms)) return POLL_TIMEOUT_MS_MAX;
  if (ms > POLL_TIMEOUT_MS_MAX) return POLL_TIMEOUT_MS_MAX;
  return ms;
}

export function boundPollIntervalMs(ms: number): number {
  if (!Number.isFinite(ms)) return POLL_INTERVAL_MS_MIN;
  if (ms > POLL_INTERVAL_MS_MAX) return POLL_INTERVAL_MS_MAX;
  if (ms < POLL_INTERVAL_MS_MIN) return POLL_INTERVAL_MS_MIN;
  return ms;
}
