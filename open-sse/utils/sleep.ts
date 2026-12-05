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

// Comparisons against the constant (an upper-bound check static analysis can see): NaN, 0 and
// negative values wait 0 ms; above the timer's range, the range's end.
function timerDelay(ms: number): number {
  if (!(ms > 0)) return 0;
  if (ms > MAX_TIMER_MS) return MAX_TIMER_MS;
  return ms;
}

export function sleep(ms: number): Promise<void> {
  const delay = timerDelay(ms);
  return new Promise((resolve) => setTimeout(resolve, delay));
}
