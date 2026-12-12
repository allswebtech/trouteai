import { isLocalStreamLifecycleError } from "@/shared/utils/circuitBreaker.ts";
import {
  markLocalRateLimitError,
  LEGACY_RATE_LIMIT_QUEUE_TIMEOUT_CODE,
} from "../../services/rateLimitManager/errors.ts";

/**
 * Rethrow a hierarchical-admission failure. Aborts, stream-lifecycle errors and coded
 * semaphore errors pass through unchanged (SEMAPHORE_QUEUE_FULL is a 429 admission signal
 * the combo cascade reads); only a bare time-budget timeout becomes the LEGACY queue 503.
 */
export function rethrowAdmissionError(error: unknown): never {
  const err = error as { name?: unknown; code?: unknown } | null;
  if (err?.name === "AbortError" || err?.code === "ABORT_ERR") throw error;
  if (isLocalStreamLifecycleError(error)) throw error;
  if (err?.code === undefined) {
    throw markLocalRateLimitError(error as Error, LEGACY_RATE_LIMIT_QUEUE_TIMEOUT_CODE);
  }
  throw error;
}

/** What is left of a queue-wait budget that started at `startedAt`. */
export function remainingQueueBudgetMs(budgetMs: number, startedAt: number): number | undefined {
  // budgetMs 0 is the documented "no queue deadline" sentinel; returning 0
  // here would make withRateLimit read it as "budget exhausted" and 503 every request.
  if (budgetMs <= 0) return undefined;
  return Math.max(0, budgetMs - (Date.now() - startedAt));
}

/**
 * A request the local queue never sent: it waited past the queue budget, or its account is still
 * paused after its own 429. Both are reported as the 429 they are (rate limited), never as a
 * provider failure; `busyRetryAfterMs` is set for the queue wait, whose answer is the busy 429
 * with Retry-After.
 */
export function localNotSentFailure(
  error: unknown
): { status: 429; code: string; busyRetryAfterMs: number | null } | null {
  let code: unknown;
  let retryAfterMs: unknown;
  try {
    code = (error as { code?: unknown } | null)?.code;
    retryAfterMs = (error as { retryAfterMs?: unknown } | null)?.retryAfterMs;
  } catch {
    return null;
  }
  if (code === "RATE_LIMIT_COOLDOWN") return { status: 429, code, busyRetryAfterMs: null };
  if (code === LEGACY_RATE_LIMIT_QUEUE_TIMEOUT_CODE) {
    return { status: 429, code, busyRetryAfterMs: Number(retryAfterMs) || 1000 };
  }
  return null;
}
