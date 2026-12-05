/**
 * The end of a guessed quota hold (the reset date was not known): the usage sync is asked for
 * that account first. When it says the quota is used up until a date, the account is held until
 * then; otherwise (quota left, or the sync could not answer) the hold ends and one request may
 * find out. One question per account at a time; never throws.
 */
import { updateProviderConnection } from "@/lib/db/providers";
import { fetchAndPersistProviderLimits } from "@/lib/usage/providerLimits";
import { KNOWN_QUOTA_HOLD, usedUpResetAt } from "@trouteai/open-sse/services/monthlyQuota.ts";

const running = new Map<string, Promise<"held" | "released">>();

export async function recheckQuotaHold(connectionId: string): Promise<"held" | "released"> {
  let quotas: Record<string, unknown> | null = null;
  try {
    const { usage } = await fetchAndPersistProviderLimits(connectionId, "scheduled");
    // Old numbers shown after a failed fetch (`_stale`) are no answer: the hold ends.
    quotas = usage?._stale
      ? null
      : ((usage?.quotas as Record<string, unknown> | undefined) ?? null);
  } catch {
    // The sync could not answer: the hold ends and one request finds out.
  }
  const resetAt = usedUpResetAt(quotas);
  if (resetAt) {
    await updateProviderConnection(connectionId, {
      rateLimitedUntil: resetAt,
      testStatus: "unavailable",
      lastErrorType: "quota_exhausted",
      lastErrorSource: KNOWN_QUOTA_HOLD,
    } as never);
    console.log(
      `[QuotaHold] ${connectionId.slice(0, 8)} quota still used up, held back until ${resetAt} (date from the usage sync)`
    );
    return "held";
  }
  await updateProviderConnection(connectionId, {
    testStatus: "active",
    rateLimitedUntil: null,
    lastError: null,
    lastErrorAt: null,
    lastErrorType: null,
    lastErrorSource: null,
    errorCode: null,
    backoffLevel: 0,
  } as never);
  console.log(
    `[QuotaHold] ${connectionId.slice(0, 8)} hold ended (${quotas ? "the usage sync shows quota" : "the usage sync gave no date"})`
  );
  return "released";
}

/** Starts the question for this account unless one is already open; returns its promise. */
export function startQuotaHoldRecheck(connectionId: string): Promise<"held" | "released"> {
  const open = running.get(connectionId);
  if (open) return open;
  const p = recheckQuotaHold(connectionId)
    .catch(() => "released" as const)
    .finally(() => running.delete(connectionId));
  running.set(connectionId, p);
  return p;
}
