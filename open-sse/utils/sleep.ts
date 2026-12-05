/**
 * Shared sleep utility to pause execution for a given number of milliseconds.
 *
 * Callers pass waits that come from requests and upstream answers. setTimeout treats a delay
 * above 2^31-1 ms as 1 ms, so a huge value would turn a poll loop into a tight loop: the
 * delay is kept inside the timer's range (and NaN or a negative value waits 0 ms, as before).
 *
 * @param ms - Number of milliseconds to sleep
 * @returns Promise that resolves after the specified time
 */
const MAX_TIMER_MS = 2_147_483_647;

export function sleep(ms: number): Promise<void> {
  const delay = Number.isFinite(ms)
    ? Math.min(Math.max(ms, 0), MAX_TIMER_MS)
    : ms > 0
      ? MAX_TIMER_MS
      : 0;
  return new Promise((resolve) => setTimeout(resolve, delay));
}
