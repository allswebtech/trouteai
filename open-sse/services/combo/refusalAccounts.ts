/**
 * The accounts that refused one combo request with no output, per model key
 * (requestScopedReplayKey). A refusal before any content on one account goes on to the next
 * account; once a second, different account of the same model has refused the same request, the
 * request itself is refused, so the model's remaining accounts are skipped and the first refusal
 * is the answer. A truly refused request then costs two accounts, not every account of the combo.
 */
export type RefusedAccounts = Map<string, Set<string>>;

/** The key an attempt is known by when it names no account. */
export const ATTEMPT_ACCOUNT_PREFIX = "attempt:";

/**
 * The account an attempt ran on: the connection the answer names, else the step's own account,
 * else the attempt's position (one attempt, never confused with an account).
 */
export function refusedAccountKey(
  selectedConnectionId: string | null | undefined,
  targetConnectionId: string | null | undefined,
  attemptIndex: number
): string {
  return selectedConnectionId || targetConnectionId || `${ATTEMPT_ACCOUNT_PREFIX}${attemptIndex}`;
}

/**
 * Note that `accountKey` refused this request on `modelKey`. True when this makes a second,
 * different account that refused it: the request is refused. The same account twice is false.
 */
export function noteRefusedAccount(
  seen: RefusedAccounts,
  modelKey: string,
  accountKey: string
): boolean {
  let accounts = seen.get(modelKey);
  if (!accounts) {
    accounts = new Set();
    seen.set(modelKey, accounts);
  }
  if (accounts.has(accountKey)) return false;
  accounts.add(accountKey);
  return accounts.size >= 2;
}

/** The real accounts (not attempt positions) that refused this request on `modelKey`. */
export function refusedAccountsOf(seen: RefusedAccounts, modelKey: string): string[] {
  return [...(seen.get(modelKey) ?? [])].filter((key) => !key.startsWith(ATTEMPT_ACCOUNT_PREFIX));
}

/** The one log line when a request is refused on two accounts. */
export function requestRefusedLine(modelStr: string): string {
  return `${modelStr} refused on 2 accounts of this request: the request is refused; the refusal is the answer`;
}
