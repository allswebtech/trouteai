// Waits a request names for an upstream task (timeout_ms, poll_interval_ms and the like) stay
// inside fixed bounds. A timer above 2^31-1 ms fires at once, so an unbounded interval became a
// tight loop of requests to the upstream, and an unbounded timeout held the request open for ever.
// The same bounds as the KIE task poll (open-sse/executors/kie.ts).
export const POLL_TIMEOUT_MS_MAX = 30 * 60_000;
export const POLL_INTERVAL_MS_MIN = 250;
export const POLL_INTERVAL_MS_MAX = 30_000;

export function boundPollTimeoutMs(ms: number): number {
  return Number.isNaN(ms) ? POLL_TIMEOUT_MS_MAX : Math.min(ms, POLL_TIMEOUT_MS_MAX);
}

export function boundPollIntervalMs(ms: number): number {
  return Number.isFinite(ms)
    ? Math.min(Math.max(ms, POLL_INTERVAL_MS_MIN), POLL_INTERVAL_MS_MAX)
    : POLL_INTERVAL_MS_MIN;
}
