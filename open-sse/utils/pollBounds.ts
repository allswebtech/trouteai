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

// The same bounds for a value straight from the request (`poll_interval_ms`, `timeout_ms`,
// `poll_timeout_ms` of async media jobs): only the caller's value is clamped; the fallback (a
// built-in or operator-configured default) is trusted and kept as it is.

/** Longest single wait between two polls. */
export const MAX_CALLER_POLL_INTERVAL_MS = POLL_INTERVAL_MS_MAX;

/**
 * Longest single wait between two polls of a VIDEO job. A video takes minutes to render and some
 * providers document one-minute polling, so callers may ask for up to 2 minutes.
 */
export const MAX_CALLER_VIDEO_POLL_INTERVAL_MS = 120_000;

/** Longest total polling window a caller may ask for (10 minutes). */
export const MAX_CALLER_POLL_TIMEOUT_MS = 600_000;

/** A whole number of milliseconds ≥ 1 from the request, or null when absent or unusable. */
function positiveWholeMs(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const ms = Math.floor(n);
  return ms >= 1 ? ms : null;
}

/**
 * The caller's value clamped to `ceiling`, or `fallback` when the caller sent none. A fallback
 * above the ceiling stays reachable, so a ceiling never shortens a default.
 */
export function clampCallerMs(value: unknown, fallback: number, ceiling: number): number {
  const requested = positiveWholeMs(value);
  if (requested === null) return fallback;
  return Math.min(requested, Math.max(ceiling, fallback));
}

// An interval the caller names never goes below POLL_INTERVAL_MS_MIN: a 1 ms interval is a tight
// loop of requests to the upstream with the operator's credential.
function callerIntervalMs(value: unknown, fallback: number, ceiling: number): number {
  const ms = clampCallerMs(value, fallback, ceiling);
  if (positiveWholeMs(value) === null) return ms;
  return ms < POLL_INTERVAL_MS_MIN ? POLL_INTERVAL_MS_MIN : ms;
}

export function clampPollIntervalMs(value: unknown, fallback: number): number {
  return callerIntervalMs(value, fallback, MAX_CALLER_POLL_INTERVAL_MS);
}

/** Same as clampPollIntervalMs with the video ceiling (MAX_CALLER_VIDEO_POLL_INTERVAL_MS). */
export function clampVideoPollIntervalMs(value: unknown, fallback: number): number {
  return callerIntervalMs(value, fallback, MAX_CALLER_VIDEO_POLL_INTERVAL_MS);
}

export function clampPollTimeoutMs(value: unknown, fallback: number): number {
  return clampCallerMs(value, fallback, MAX_CALLER_POLL_TIMEOUT_MS);
}
