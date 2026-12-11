import { HTTP_STATUS } from "@trouteai/open-sse/config/constants.ts";
import { errorResponse } from "@trouteai/open-sse/utils/error.ts";
import { buildAntigravityPoolBusyResponse } from "@/sse/services/antigravityLeaseLifecycle";
import { buildManagedLeaseSelectionErrorResponse } from "@/sse/services/leaseContext";
import { handleNoCredentials } from "@/sse/handlers/chatHelpers";

/** Credential selection found no account whose endpoint serves the requested model. */
export type ModelUnavailableSelection = { modelUnavailable: true };

/** Credential selection found an account, but its exclusive lease is held by another request. */
export type LeaseUnavailableSelection = {
  leaseUnavailable: true;
  retryHintAtMs?: number;
  width?: number;
};

export type UnusableSelection = ModelUnavailableSelection | LeaseUnavailableSelection;

/**
 * The verdicts of a managed (exclusive) lease. Their builders return the flag as a widened
 * boolean that is always true.
 */
export type LeaseVerdictSelection =
  | { leaseRequired: boolean }
  | { leaseFenceStale: boolean }
  | { leaseConnectionMismatch: boolean }
  | { waitingForCapacity: boolean }
  // The lease policy's refusal, keyed by the name of its flag (one of the three above).
  | { [leaseFlag: string]: boolean | undefined };

/** Every account left for the provider has a refused key, is banned or is out of credit. */
export type ExpiredSelection = {
  allExpired: boolean;
  expiredCount?: number;
  expiredStatus?: string;
};

/** A lease claimed without its account's secrets (materializeCredentials: false). */
export type LeaseOnlySelection = { exclusiveLease: unknown };

/** Every answer of credential selection that is a verdict, not an account (rate limits aside). */
export type SelectionVerdict =
  UnusableSelection | LeaseVerdictSelection | ExpiredSelection | LeaseOnlySelection;

const LEASE_FLAGS = [
  "leaseRequired",
  "leaseFenceStale",
  "leaseConnectionMismatch",
  "waitingForCapacity",
] as const;

/**
 * A selection result that is a verdict, not an account. It is a truthy object without a
 * secret, so a route that only tests `!credentials` would dispatch with it.
 */
export function isUnusableSelection(value: unknown): value is UnusableSelection {
  if (!value || typeof value !== "object") return false;
  const record = value as { modelUnavailable?: unknown; leaseUnavailable?: unknown };
  return record.modelUnavailable === true || record.leaseUnavailable === true;
}

/** Any verdict of credential selection except the rate-limit one (each route answers that). */
export function isSelectionVerdict(value: unknown): value is SelectionVerdict {
  if (isUnusableSelection(value)) return true;
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    record.allExpired === true ||
    LEASE_FLAGS.some((flag) => record[flag] === true) ||
    (record.exclusiveLease !== undefined && !("apiKey" in record) && !("accessToken" in record))
  );
}

/** The lease flags of a selection verdict; a granted lease or an account carries none of them. */
export function leaseSelectionVerdict(selection: object) {
  const flag = (value: unknown) => value === true;
  const count = (value: unknown) => (typeof value === "number" ? value : undefined);
  return {
    leaseRequired: "leaseRequired" in selection && flag(selection.leaseRequired),
    leaseFenceStale: "leaseFenceStale" in selection && flag(selection.leaseFenceStale),
    leaseConnectionMismatch:
      "leaseConnectionMismatch" in selection && flag(selection.leaseConnectionMismatch),
    waitingForCapacity: "waitingForCapacity" in selection && flag(selection.waitingForCapacity),
    retryAfter:
      "retryAfter" in selection && typeof selection.retryAfter === "string"
        ? selection.retryAfter
        : null,
    eligibleCount: "eligibleCount" in selection ? count(selection.eligibleCount) : undefined,
    freeCount: "freeCount" in selection ? count(selection.freeCount) : undefined,
  };
}

/** The answers chat gives for the same verdicts: 404 model_not_found, or 503 pool busy. */
export function unusableSelectionResponse(selection: UnusableSelection): Response {
  if ("leaseUnavailable" in selection && selection.leaseUnavailable === true) {
    const retryHintAtMs =
      typeof selection.retryHintAtMs === "number" && Number.isFinite(selection.retryHintAtMs)
        ? selection.retryHintAtMs
        : Date.now();
    return buildAntigravityPoolBusyResponse(retryHintAtMs, selection.width);
  }
  return errorResponse(
    HTTP_STATUS.NOT_FOUND,
    "Model is unavailable for the selected upstream endpoint",
    { code: "model_not_found" }
  );
}

/**
 * The answer for any verdict, as chat gives it: the two above, the lease answers (409, or 429
 * while waiting for capacity), and for accounts that all need reconnecting 401 (402 when out
 * of credit).
 */
export function selectionVerdictResponse(selection: SelectionVerdict, provider: string): Response {
  if (isUnusableSelection(selection)) return unusableSelectionResponse(selection);
  const lease = buildManagedLeaseSelectionErrorResponse(leaseSelectionVerdict(selection));
  if (lease) return lease;
  return handleNoCredentials(selection, null, provider, "", null, null);
}
