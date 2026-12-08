/**
 * A sample of the gateway's own memory in the log every few minutes (rss, heap, external), so
 * a slow time can be matched with the gateway's memory afterwards. The timer never keeps the
 * process alive.
 */

const MB = 1024 * 1024;
const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;
let timer: ReturnType<typeof setInterval> | null = null;

/** One log line of the process memory, in megabytes. */
export function memorySampleLine(usage: NodeJS.MemoryUsage = process.memoryUsage()): string {
  const mb = (n: number) => Math.round(n / MB);
  return (
    `[MEMORY] rss ${mb(usage.rss)} MB, heap used ${mb(usage.heapUsed)} MB of ${mb(usage.heapTotal)} MB` +
    `, external ${mb(usage.external)} MB, array buffers ${mb(usage.arrayBuffers || 0)} MB`
  );
}

/** Starts the sample (once); every `intervalMs`, 5 minutes by default. */
export function startMemorySampler(intervalMs = DEFAULT_INTERVAL_MS): void {
  if (timer) return;
  timer = setInterval(() => console.log(memorySampleLine()), Math.max(1000, intervalMs));
  timer.unref?.();
}

/** For tests only. */
export function stopMemorySampler(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
