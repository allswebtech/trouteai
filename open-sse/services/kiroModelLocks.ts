/**
 * A Kiro model that one account cannot use for a while, while the same account still serves the
 * other models: Kiro switches a model off on an account for a time (it then refuses every request
 * for that model before answering, with no refusal category), or the account reached its overage
 * limit for that model (402 "You have reached the limit for overages."). Before, the first reached
 * the client as an empty answer and the second held the whole account back until the month's end.
 *
 * Now that model is locked on that account only (the selection skips it for that model), with a
 * reason the dashboard shows and a cooldown that grows when it happens again, and the same request
 * goes to the next account. Locks live in memory: a restart tries the model again once.
 */
import { getModelLockoutInfo, lockModel } from "./accountFallback.ts";

/** `reason` in the executor's error body for a model Kiro switched off on this account. */
export const KIRO_MODEL_UNAVAILABLE_CODE = "KIRO_MODEL_UNAVAILABLE";
/** Lock reason: Kiro switched the model off on this account for now. */
export const KIRO_MODEL_OFF_LOCK = "kiro_model_unavailable";
/** Lock reason: the account reached Kiro's limit for this model (overage limit). */
export const KIRO_MODEL_LIMIT_LOCK = "kiro_model_limit";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Cooldowns one after the other when it happens again within REPEAT_WINDOW_MS. */
const OFF_STEPS_MS = [10 * MINUTE, 30 * MINUTE, 2 * HOUR, 6 * HOUR];
const LIMIT_STEPS_MS = [1 * HOUR, 3 * HOUR, 6 * HOUR, 24 * HOUR];
const REPEAT_WINDOW_MS = 24 * HOUR;
const REPEATS_MAX = 2000;
const repeats = new Map<string, { count: number; at: number }>();

export type KiroModelLockKind = "off" | "limit";

/**
 * A refusal with no category on several accounts at once is about the request (or Kiro as a
 * whole), not about one account: after OFF_BURST_ACCOUNTS accounts were locked "off" for a model
 * within OFF_BURST_WINDOW_MS, a further one is passed on as the refusal it is, so one request can
 * never lock a model on every account.
 */
const OFF_BURST_ACCOUNTS = 3;
const OFF_BURST_WINDOW_MS = 5 * MINUTE;
const offBursts = new Map<string, Map<string, number>>();

function recentOffAccounts(model: string, nowMs: number): Map<string, number> {
  const seen = offBursts.get(model) ?? new Map<string, number>();
  for (const [account, at] of seen) if (nowMs - at >= OFF_BURST_WINDOW_MS) seen.delete(account);
  if (seen.size === 0) offBursts.delete(model);
  return seen;
}

/** False once a burst of accounts refused this model with no category (see above). */
export function mayTreatKiroRefusalAsModelOff(
  connectionId: unknown,
  model: string,
  nowMs = Date.now()
): boolean {
  const seen = recentOffAccounts(model, nowMs);
  if (typeof connectionId === "string" && seen.has(connectionId)) return true;
  return seen.size < OFF_BURST_ACCOUNTS;
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

/** Which per-model lock a Kiro failure means, or null for any other failure. */
export function kiroModelLockKind(
  status: number,
  errorText: unknown,
  extra: { code?: unknown; body?: unknown } = {}
): KiroModelLockKind | null {
  const text = `${textOf(errorText)} ${textOf(extra.code)} ${textOf(extra.body)}`;
  if (
    text.includes(KIRO_MODEL_UNAVAILABLE_CODE) ||
    /switched .{1,80} off on this account/.test(text)
  )
    return "off";
  if (status === 402 && /limit for overages/i.test(text)) return "limit";
  return null;
}

/**
 * Lock `model` on this Kiro account. Returns the lock's reason, its length and its end.
 */
export function lockKiroModel(
  connectionId: string,
  model: string,
  kind: KiroModelLockKind,
  lastError = "",
  nowMs = Date.now()
): { reason: string; cooldownMs: number; until: string } {
  const reason = kind === "off" ? KIRO_MODEL_OFF_LOCK : KIRO_MODEL_LIMIT_LOCK;
  const steps = kind === "off" ? OFF_STEPS_MS : LIMIT_STEPS_MS;
  const key = `${connectionId}\u0000${model}\u0000${kind}`;
  const last = repeats.get(key);
  const count = last && nowMs - last.at < REPEAT_WINDOW_MS ? last.count + 1 : 1;
  repeats.delete(key);
  if (repeats.size >= REPEATS_MAX) {
    const oldest = repeats.keys().next().value;
    if (oldest !== undefined) repeats.delete(oldest);
  }
  repeats.set(key, { count, at: nowMs });
  const cooldownMs = steps[Math.min(count, steps.length) - 1];
  if (kind === "off") {
    const seen = recentOffAccounts(model, nowMs);
    seen.set(connectionId, nowMs);
    if (offBursts.size >= REPEATS_MAX && !offBursts.has(model)) offBursts.clear();
    offBursts.set(model, seen);
  }
  lockModel("kiro", connectionId, model, reason, cooldownMs, {
    failureCount: count,
    lastFailureAt: nowMs,
    ...(lastError ? { lastError: lastError.slice(0, 200) } : {}),
  });
  return { reason, cooldownMs, until: new Date(nowMs + cooldownMs).toISOString() };
}

/** The lock of `model` on this account, if any (for logs and checks). */
export function kiroModelLock(connectionId: string, model: string) {
  return getModelLockoutInfo("kiro", connectionId, model);
}

/** @internal for checks: forget the repeat counts. */
export function resetKiroModelLockRepeats(): void {
  repeats.clear();
  offBursts.clear();
}
