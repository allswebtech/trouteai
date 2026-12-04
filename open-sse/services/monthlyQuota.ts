/**
 * A provider's answer that says the account's monthly quota is used up, and how long the
 * account is held back.
 *
 * Kiro refuses a request of an account at its monthly limit with 402 (`reason:
 * MONTHLY_REQUEST_COUNT`, "You have reached the limit."); the same reason in a 429 means the
 * same. Such an account is not broken: it answers again at its reset. Before, the 402 made it
 * "credits exhausted", a mark nothing clears by itself.
 *
 * The hold: until the reset time the provider's own usage answer gave, when it is known (Kiro's
 * `nextDateReset`, kept by the usage sync). When it is not known, for 24 hours; at the end of
 * such a guessed hold the usage sync is asked for that account first (it may know the date now)
 * and only then may one request find out. While that question is open the account stays held.
 */

const KIRO_MONTHLY_REASON = "MONTHLY_REQUEST_COUNT";

/** `lastErrorSource` of a hold whose end is a guess (the reset date was not known). */
export const GUESSED_QUOTA_HOLD = "quota_guess";
/** `lastErrorSource` of a hold until the reset date the provider gave. */
export const KNOWN_QUOTA_HOLD = "quota_reset";
/** How long a hold lasts when the reset date is not known. */
export const GUESSED_HOLD_MS = 24 * 60 * 60 * 1000;
/** How long the end of a guessed hold waits for the usage sync's answer at most. */
export const QUOTA_RECHECK_WINDOW_MS = 30 * 1000;

/** True when this upstream answer says the account's monthly quota is used up. */
export function isMonthlyQuotaRefusal(
  provider: string | null | undefined,
  status: number,
  errorText: string | null | undefined
): boolean {
  if (provider !== "kiro") return false;
  const text = String(errorText || "");
  if (text.toUpperCase().includes(KIRO_MONTHLY_REASON)) return status === 402 || status === 429;
  return status === 402 && /reached the limit/i.test(text);
}

/**
 * The hold of an account refused now: until the known reset when it is ahead, else 24 hours
 * (a guess, checked with the usage sync at its end).
 */
export function monthlyQuotaHold(
  knownResetAt: string | null,
  nowMs = Date.now()
): { until: string; source: string } {
  const known = knownResetAt ? new Date(knownResetAt).getTime() : NaN;
  if (Number.isFinite(known) && known > nowMs) {
    return { until: new Date(known).toISOString(), source: KNOWN_QUOTA_HOLD };
  }
  return { until: new Date(nowMs + GUESSED_HOLD_MS).toISOString(), source: GUESSED_QUOTA_HOLD };
}

type HoldView = {
  rateLimitedUntil?: string | null;
  lastErrorType?: string | null;
  lastErrorSource?: string | null;
};

function untilMs(conn: HoldView): number {
  const raw = conn.rateLimitedUntil;
  if (!raw) return NaN;
  return new Date(/^\d+$/.test(String(raw)) ? Number(raw) : raw).getTime();
}

/** A guessed hold whose time has passed: the usage sync must be asked before any request. */
export function isGuessedHoldDue(conn: HoldView, nowMs = Date.now()): boolean {
  const ms = untilMs(conn);
  return (
    conn.lastErrorType === "quota_exhausted" &&
    conn.lastErrorSource === GUESSED_QUOTA_HOLD &&
    Number.isFinite(ms) &&
    ms <= nowMs
  );
}

/**
 * Until when the account is held, for the account choice: its `rateLimitedUntil`, except that a
 * guessed hold that has passed lasts on for the time the usage sync takes to answer.
 */
export function heldUntil(conn: HoldView, nowMs = Date.now()): string | null {
  if (isGuessedHoldDue(conn, nowMs)) {
    return new Date(nowMs + QUOTA_RECHECK_WINDOW_MS).toISOString();
  }
  return conn.rateLimitedUntil ?? null;
}

/**
 * From the usage sync's quotas: the earliest reset still ahead of a quota that is used up, or
 * null (quota left, or no reset given).
 */
export function usedUpResetAt(
  quotas: Record<string, unknown> | null | undefined,
  nowMs = Date.now()
): string | null {
  let best: number | null = null;
  for (const raw of Object.values(quotas || {})) {
    const q = (raw || {}) as Record<string, unknown>;
    if (q.unlimited === true) continue;
    const remaining =
      typeof q.remaining === "number"
        ? q.remaining
        : typeof q.remainingPercentage === "number"
          ? q.remainingPercentage
          : null;
    if (remaining === null || remaining > 0) continue;
    const ms = q.resetAt ? new Date(String(q.resetAt)).getTime() : NaN;
    if (Number.isFinite(ms) && ms > nowMs && (best === null || ms < best)) best = ms;
  }
  return best === null ? null : new Date(best).toISOString();
}
