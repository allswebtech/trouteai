/**
 * The background jobs a user turns on keep an interval timer while they run, so the start only
 * starts the ones already on (instrumentation-node). A write that turns one on or off starts or
 * stops it here, so the change holds without a restart and an install with the feature off keeps
 * no timer. Best effort: a job that cannot start is logged and never fails the write.
 */

function warn(job: string, error: unknown): void {
  console.warn(
    `[SETTINGS] Could not apply the ${job} switch:`,
    error instanceof Error ? error.message : error
  );
}

/** After a settings write: start or stop the jobs whose switch the write named. */
export async function applyOptInJobSettings(
  updates: Record<string, unknown>,
  settings: Record<string, unknown>
): Promise<void> {
  if (Object.prototype.hasOwnProperty.call(updates, "bankedResetAutoApply")) {
    try {
      const [{ mergeBankedResetAutoApplySettings }, job] = await Promise.all([
        import("@/lib/usage/bankedResetPolicy"),
        import("@/lib/services/bankedResetAutoApply"),
      ]);
      if (mergeBankedResetAutoApplySettings(settings.bankedResetAutoApply).enabled) {
        job.startBankedResetAutoApply();
      } else {
        job.stopBankedResetAutoApply();
      }
    } catch (error) {
      warn("banked-reset auto-apply", error);
    }
  }

  if (Object.prototype.hasOwnProperty.call(updates, "codexSpendExpiringResetCredits")) {
    const credits = settings.codexSpendExpiringResetCredits as { enabled?: unknown } | undefined;
    try {
      const job = await import("@/lib/services/codexResetCreditAutospend");
      if (credits?.enabled === true) job.startCodexResetCreditAutospend();
      else job.stopCodexResetCreditAutospend();
    } catch (error) {
      warn("Codex reset-credit auto-spend", error);
    }
  }
}

/** After a wake-up task write: the scheduler runs while a task is switched on, never without. */
export async function applyCodexWakeupTasks(anyEnabled: boolean): Promise<void> {
  try {
    const job = await import("@/lib/services/codexWakeups");
    if (anyEnabled) job.startCodexWakeups();
    else job.stopCodexWakeups();
  } catch (error) {
    warn("Codex wake-up", error);
  }
}
