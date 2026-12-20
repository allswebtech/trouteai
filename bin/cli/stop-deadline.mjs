// The `trouteai` command starts the server as a child process and passes stop signals on. The
// server ends itself in time (src/lib/gracefulShutdown.ts: the drain, then a hard exit), but
// only while its event loop runs: synchronous work (a long SQLite statement) holds the timer
// that would end it. Then the command ends the server itself, before a service manager's stop
// wait runs out and kills both.

/** Margin beyond the server's own limits before the command ends it. */
export const STOP_DEADLINE_MARGIN_MS = 10_000;

/**
 * The wait after a stop signal: the server's drain (SHUTDOWN_TIMEOUT_MS, 7 s when unset or not
 * a number), its clean-up limit (2.5 s) and the margin.
 */
export function resolveStopDeadlineMs(shutdownTimeout) {
  const parsed = Number.parseInt(String(shutdownTimeout ?? ""), 10);
  const drain = Number.isNaN(parsed) ? 7000 : Math.max(0, parsed);
  return drain + 2500 + STOP_DEADLINE_MARGIN_MS;
}

/**
 * Once the child was asked to stop: kill it when it still runs after `waitMs`. `onKill` runs
 * just before. Returns the timer (unref'd: the child itself keeps the command alive).
 */
export function armStopDeadline(child, waitMs, onKill) {
  const timer = setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      onKill?.();
    } catch {}
    try {
      child.kill("SIGKILL");
    } catch {}
  }, waitMs);
  timer.unref?.();
  return timer;
}
