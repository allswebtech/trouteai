/**
 * The waits of a round-robin request, all inside its one wait budget.
 *
 * A conversation's prompt cache lives on the account that answered it, and a turn sent to
 * another account pays for the whole prefix again. So a turn whose own account is only cooling
 * for a short while (a 429 with a near reset, or the lock such an answer left) waits for it
 * instead of moving; and when every account is cooling, the request waits for the first one
 * that comes back instead of handing the client an error it would retry anyway.
 */
import { getAllModelLockouts, getModelLockoutInfo } from "../accountFallback.ts";
import { getRemainingCooldownMs } from "../providerCooldownTracker.ts";
import * as semaphore from "../rateLimitSemaphore.ts";

/** An account as the logs show it: its first eight characters. */
export function maskAccount(connectionId: string | null | undefined): string {
  return connectionId ? String(connectionId).slice(0, 8) : "-";
}

/** When a 429 answer says to ask again (ms since the epoch), from its Retry-After; or null. */
export function retryAtFromAnswer(result: Response | null | undefined): number | null {
  if (result?.status !== 429) return null;
  const raw = result.headers?.get?.("retry-after");
  if (!raw) return null;
  const seconds = Number(raw);
  const at = Number.isFinite(seconds) ? Date.now() + seconds * 1000 : new Date(raw).getTime();
  return Number.isFinite(at) ? at : null;
}

/**
 * When a short rate-limit lock on this account's model ends (ms since the epoch), or null when
 * there is none. A used-up quota is no short lock: it never counts here.
 */
export function shortLockEndsAt(
  provider: string | null | undefined,
  connectionId: string | null | undefined,
  rawModel: string | null | undefined
): number | null {
  if (!provider || !connectionId || !rawModel) return null;
  const info = getModelLockoutInfo(provider, connectionId, rawModel);
  if (!info || !(info.remainingMs > 0) || info.reason === "quota_exhausted") return null;
  return Date.now() + info.remainingMs;
}

/**
 * When a target that was just skipped can be asked again (ms since the epoch): the latest end of
 * what holds it back that has a known end (its model lock, its slot pause, the provider
 * cooldown), or null when nothing with a known end holds it back.
 */
export function targetUsableAt(opts: {
  provider: string | null | undefined;
  connectionId: string | null | undefined;
  rawModel: string | null | undefined;
  slotKey: string;
  providerCooldown?: { enabled: boolean; settings: unknown } | null;
}): number | null {
  const ends: number[] = [];
  const lock = shortLockEndsAt(opts.provider, opts.connectionId, opts.rawModel);
  if (lock !== null) ends.push(lock);
  const pause = semaphore.pausedUntil(opts.slotKey);
  if (pause !== null) ends.push(pause);
  if (opts.providerCooldown?.enabled && opts.provider && opts.provider !== "unknown") {
    const left = getRemainingCooldownMs(
      opts.provider,
      opts.connectionId ?? undefined,
      opts.providerCooldown.settings as never
    );
    if (left > 0) ends.push(Date.now() + left);
  }
  return ends.length > 0 ? Math.max(...ends) : null;
}

/** Whole seconds, at least one, for a log line or a sentence. */
export function seconds(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000));
}

/** Sleeps `ms` unless the client leaves first; true when the whole time passed. */
export function waitUnlessLeft(ms: number, signal?: AbortSignal | null): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (!(ms > 0)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** A message without a "(reset after ...)" at its end: the final answer adds the true one. */
export function withoutResetNote(message: string): string {
  return message.replace(/(\s*\(reset after [^()]*\))+\s*$/, "");
}

// ── What an account takes: learned from its own refusals ─────────────────────────────────────
// A provider that limits a rate refuses the request that goes over it. The requests sent to an
// account in the window before such a refusal are what it took; from then on, for a while, the
// combo sends it no more than that in any window of that length, and a request that would go
// over waits for the window to move on instead of drawing the next refusal.
const START_HISTORY_MS = 60_000;
const LEARNED_FOR_MS = 60_000;
const MAX_PACED_KEYS = 2_000;
const startsByKey = new Map<string, number[]>();
const learnedByKey = new Map<string, { limit: number; windowMs: number; until: number }>();

function trimmed(key: string, now: number): number[] {
  const list = (startsByKey.get(key) ?? []).filter((t) => now - t < START_HISTORY_MS);
  if (list.length > 0) startsByKey.set(key, list);
  else startsByKey.delete(key);
  return list;
}

/** Notes a request sent to the account behind this slot key now. */
export function noteStart(key: string): void {
  const now = Date.now();
  const list = trimmed(key, now);
  list.push(now);
  startsByKey.set(key, list);
  if (startsByKey.size > MAX_PACED_KEYS) {
    const oldest = startsByKey.keys().next().value;
    if (oldest !== undefined) startsByKey.delete(oldest);
  }
}

/**
 * The account refused a request for a rate whose window resets after `windowMs`: what it took is
 * the number of requests sent to it in that window before the refused one (at least one).
 */
export function learnFromRateRefusal(key: string, windowMs: number): void {
  const now = Date.now();
  const window = Math.max(1_000, Math.min(windowMs, 60_000));
  const sentInWindow = trimmed(key, now).filter((t) => now - t < window).length;
  const limit = Math.max(1, sentInWindow - 1);
  const before = learnedByKey.get(key);
  learnedByKey.delete(key);
  learnedByKey.set(key, {
    limit: before && before.until > now ? Math.min(before.limit, limit) : limit,
    windowMs: window,
    until: now + LEARNED_FOR_MS,
  });
  if (learnedByKey.size > MAX_PACED_KEYS) {
    const oldest = learnedByKey.keys().next().value;
    if (oldest !== undefined) learnedByKey.delete(oldest);
  }
}

/** How long a request must wait before it may be sent to this account (0: now). */
export function paceWaitMs(key: string): number {
  const now = Date.now();
  const learned = learnedByKey.get(key);
  if (!learned) return 0;
  if (learned.until <= now) {
    learnedByKey.delete(key);
    return 0;
  }
  const inWindow = trimmed(key, now).filter((t) => now - t < learned.windowMs);
  if (inWindow.length < learned.limit) return 0;
  return Math.max(1, inWindow[inWindow.length - learned.limit] + learned.windowMs - now);
}

/** For tests only. */
export function resetPacing(): void {
  startsByKey.clear();
  learnedByKey.clear();
}

// The wait budget of a combo request when its combo sets none: every wait inside the gateway (a
// slot, its own account, every account cooling) ends inside it, so a refusal of the gateway's own
// is still a real 429 before a streamed client's keep-alive stream opens (60 s).
export const RR_WAIT_BUDGET_MS = 45_000;

/**
 * When the short lock of one account on one model ends (ms since the epoch), under whatever
 * provider id the gateway keeps it. A step of a compatible provider names the node by its prefix
 * while the lock is kept under the node id, so a look-up by the step's provider finds nothing.
 * Null when no short lock holds the account; a used-up quota is no short lock.
 */
export function accountLockEndsAt(
  connectionId: string | null | undefined,
  rawModel: string | null | undefined
): number | null {
  if (!connectionId || !rawModel) return null;
  let end: number | null = null;
  for (const lock of getAllModelLockouts()) {
    if (lock.connectionId !== connectionId || lock.model !== rawModel) continue;
    if (!(lock.remainingMs > 0) || lock.reason === "quota_exhausted") continue;
    end = Math.max(end ?? 0, lock.until);
  }
  return end;
}

/**
 * A 429 that names a retry time later than the same-target retry delay (a used-up usage
 * window, an account paused until a reset) cannot succeed on that retry: move on to the
 * next target at once instead of waiting and asking the same account again.
 */
export function retryAfterOutlastsRetry(result: Response, retryDelayMs: number): boolean {
  if (result?.status !== 429) return false;
  const raw = result.headers?.get?.("retry-after");
  if (!raw) return false;
  const seconds = Number(raw);
  const waitMs = Number.isFinite(seconds) ? seconds * 1000 : new Date(raw).getTime() - Date.now();
  return Number.isFinite(waitMs) && waitMs > retryDelayMs;
}
