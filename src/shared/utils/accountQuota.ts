/**
 * Whether an account has quota right now and when a used-up one comes back, in plain words, and
 * how many accounts of a combo can answer now. Client-safe (no server module): the account page
 * and the combo page read the same rule the router uses (a hold until `rateLimitedUntil`).
 */

export interface QuotaAccount {
  id?: string;
  provider?: string;
  isActive?: boolean;
  testStatus?: string | null;
  rateLimitedUntil?: string | null;
  lastErrorType?: string | null;
}

const TERMINAL = new Set(["banned", "expired", "credits_exhausted"]);

function untilMs(account: QuotaAccount): number {
  const ms = account.rateLimitedUntil ? new Date(account.rateLimitedUntil).getTime() : NaN;
  return Number.isFinite(ms) ? ms : 0;
}

/** The quota of this account is used up and held back until a time still ahead. */
export function isOutOfQuota(account: QuotaAccount, now = Date.now()): boolean {
  return account.lastErrorType === "quota_exhausted" && untilMs(account) > now;
}

/** When a used-up quota comes back (ISO), else null. */
export function quotaBackAt(account: QuotaAccount, now = Date.now()): string | null {
  return isOutOfQuota(account, now) ? new Date(untilMs(account)).toISOString() : null;
}

/** The account can take a request now: switched on, not refused, not cooling, quota left. */
export function canAnswerNow(account: QuotaAccount, now = Date.now()): boolean {
  if (account.isActive === false) return false;
  if (TERMINAL.has(String(account.testStatus || ""))) return false;
  return untilMs(account) <= now;
}

/** "in 27 days", "in 5 hours", "in 12 minutes", "in a minute": how long until `at`. */
export function backInWords(at: string | null | undefined, now = Date.now()): string | null {
  const ms = at ? new Date(at).getTime() - now : NaN;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const min = Math.ceil(ms / 60_000);
  if (min <= 1) return "in a minute";
  if (min < 60) return `in ${min} minutes`;
  const hours = Math.round(min / 60);
  if (hours < 48) return `in ${hours} hour${hours === 1 ? "" : "s"}`;
  return `in ${Math.round(hours / 24)} days`;
}

type ComboStep = { connectionId?: string | null; providerId?: string | null; model?: string };

/**
 * The accounts a combo's steps stand for (a step pinned to an account names it; a step without
 * one stands for every switched-on account of its provider) and how many can answer now.
 */
export function comboAccountsReady(
  steps: ReadonlyArray<ComboStep | string>,
  accounts: ReadonlyArray<QuotaAccount>,
  now = Date.now()
): { ready: number; total: number } {
  const ids = new Set<string>();
  for (const raw of steps) {
    const step: ComboStep = typeof raw === "string" ? { model: raw } : raw || {};
    if (step.connectionId) {
      ids.add(step.connectionId);
      continue;
    }
    const provider = step.providerId || String(step.model || "").split("/")[0];
    for (const a of accounts) {
      if (a.id && a.provider === provider && a.isActive !== false) ids.add(a.id);
    }
  }
  const byId = new Map(accounts.filter((a) => a.id).map((a) => [a.id as string, a]));
  let ready = 0;
  for (const id of ids) {
    const account = byId.get(id);
    if (account && canAnswerNow(account, now)) ready++;
  }
  return { ready, total: ids.size };
}
