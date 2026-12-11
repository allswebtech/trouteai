/**
 * getProviderCredentials() can return a truthy "diagnostic sentinel"
 * object instead of null or real credentials whenever every connection for a
 * provider is terminally unusable — allExpired, allRateLimited,
 * blockedByKeyPolicy, or leaseConnectionMismatch. The chat path
 * (src/sse/handlers/chatHelpers.ts::handleNoCredentials) checks each of
 * those fields explicitly, but callers outside the chat path have
 * historically tested the return value by plain truthiness
 * (`if (creds) return creds;`), which treats the sentinel as usable
 * credentials.
 *
 * This guard centralizes that check so every non-chat caller can treat a
 * sentinel exactly like `null` instead of duplicating (and potentially
 * missing a field of) the truthiness test.
 */
export function isCredentialDiagnosticSentinel(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return Boolean(
    record.allRateLimited ||
    record.allExpired ||
    record.blockedByKeyPolicy ||
    record.leaseConnectionMismatch
  );
}

/**
 * The members of a credential selection result that are a diagnosis, not credentials. A flag is
 * `boolean` here because an object literal returned without `as const` widens its `true`.
 */
type CredentialSelectionSentinel =
  | { allRateLimited: boolean }
  | { allExpired: boolean }
  | { blockedByKeyPolicy: boolean }
  | { leaseConnectionMismatch: boolean }
  | { leaseFenceStale: boolean }
  | { leaseRequired: boolean }
  | { waitingForCapacity: boolean }
  | { modelUnavailable: boolean }
  | { leaseUnavailable: boolean }
  // A lease claimed with materializeCredentials: false: the lease, no credentials.
  | { exclusiveLease: unknown; apiKey?: never; accessToken?: never };

/**
 * True when a credential selection result is credentials a request can be sent with: not null
 * and none of the sentinels (also a managed lease refusal, a wait for capacity, a model that no
 * account serves, or an account lease that is busy). Narrows the result's type to its credential
 * members.
 */
export function isUsableCredentials<T>(
  value: T
): value is Exclude<NonNullable<T>, CredentialSelectionSentinel> {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return !(
    isCredentialDiagnosticSentinel(value) ||
    record.leaseFenceStale ||
    record.leaseRequired ||
    record.waitingForCapacity ||
    record.modelUnavailable ||
    record.leaseUnavailable ||
    (record.exclusiveLease !== undefined && !("apiKey" in record) && !("accessToken" in record))
  );
}
