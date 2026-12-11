/**
 * Shared sleep utility to pause execution for a given number of milliseconds.
 *
 * Callers pass waits that come from requests and upstream answers. setTimeout treats a delay
 * above 2^31-1 ms as 1 ms, so a huge value would turn a poll loop into a tight loop: the
 * delay is kept inside the timer's range (and NaN or a negative value waits 0 ms, as before).
 *
 * @param ms - Number of milliseconds to sleep
 * @param signal - Optional abort signal; the sleep resolves early (and clears its timer) on abort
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

export function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    signal?.addEventListener("abort", finish, { once: true });
    timer = setTimeout(finish, timerDelay(ms));
  });
}

/** Wait between attempts, stopping the retry loop if the request is cancelled. */
export async function waitForRetry(ms: number, signal?: AbortSignal | null): Promise<void> {
  await sleep(ms, signal);
  signal?.throwIfAborted();
}
