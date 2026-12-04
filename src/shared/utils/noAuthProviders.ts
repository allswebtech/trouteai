import { NOAUTH_PROVIDERS, getProviderById } from "@/shared/constants/providers";

type ProviderWithAlias = { alias?: string };
type NoAuthProviderEntry = { id: string; alias?: string };

const noAuthProviderEntries = Object.values(NOAUTH_PROVIDERS) as NoAuthProviderEntry[];

export function normalizeBlockedProviderSet(blockedProviders: unknown): Set<string> {
  const entries = blockedProviders instanceof Set ? Array.from(blockedProviders) : blockedProviders;
  return new Set(
    Array.isArray(entries)
      ? entries.filter(
          (provider): provider is string => typeof provider === "string" && provider.length > 0
        )
      : []
  );
}

export function isProviderBlockedByIdOrAlias(
  providerId: string,
  blockedProviders: unknown
): boolean {
  const blockedProviderSet = normalizeBlockedProviderSet(blockedProviders);
  const provider = getProviderById(providerId) as ProviderWithAlias | undefined;
  return (
    blockedProviderSet.has(providerId) ||
    (typeof provider?.alias === "string" && blockedProviderSet.has(provider.alias))
  );
}

export function isNoAuthProviderKey(...keys: Array<string | null | undefined>): boolean {
  return noAuthProviderEntries.some((provider) =>
    keys.some((key) => key === provider.id || key === provider.alias)
  );
}

export function isNoAuthProviderBlocked(
  blockedProviders: unknown,
  ...keys: Array<string | null | undefined>
): boolean {
  const blockedProviderSet = normalizeBlockedProviderSet(blockedProviders);
  return noAuthProviderEntries.some(
    (provider) =>
      keys.some((key) => key === provider.id || key === provider.alias) &&
      (blockedProviderSet.has(provider.id) ||
        (typeof provider.alias === "string" && blockedProviderSet.has(provider.alias)))
  );
}

/**
 * Partition a list of no-auth provider entries into the ones that are visible
 * (not blocked) and the ones currently in `blockedProviders`, matched by either
 * the provider id or its alias. Blocked entries are RETURNED (in `blocked`),
 * never discarded — the dashboard surfaces them with a "Disabled" badge + an
 * Enable button instead of silently hiding them (a disabled no-auth
 * provider used to vanish from the All Providers page with no in-place restore).
 * Order within each bucket is preserved.
 */
export function partitionNoAuthEntriesByBlocked<
  T extends { providerId: string; provider: { alias?: string } },
>(entries: T[], blockedProviders: unknown): { visible: T[]; blocked: T[] } {
  const blockedProviderSet = normalizeBlockedProviderSet(blockedProviders);
  const visible: T[] = [];
  const blocked: T[] = [];
  for (const entry of entries) {
    const alias = typeof entry.provider.alias === "string" ? entry.provider.alias : null;
    const isBlocked =
      blockedProviderSet.has(entry.providerId) || (alias !== null && blockedProviderSet.has(alias));
    (isBlocked ? blocked : visible).push(entry);
  }
  return { visible, blocked };
}

export function isNoAuthRawProviderPrefix(providerId: string, prefix: string): boolean {
  const provider = noAuthProviderEntries.find((entry) => entry.id === providerId);
  return (
    typeof provider?.alias === "string" && provider.alias !== providerId && prefix === providerId
  );
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function noAuthEntryOn(entry: NoAuthProviderEntry, enabled: Set<string>, owned: Set<string>) {
  return (
    enabled.has(entry.id) ||
    (typeof entry.alias === "string" && enabled.has(entry.alias)) ||
    owned.has(entry.id)
  );
}

/**
 * The blocked list as the dashboard shows it: the owner's own blocked entries plus every keyless
 * provider the owner has not switched on (not enabled, no account row of theirs). A keyless
 * provider is off until the owner turns it on.
 */
export function effectiveBlockedProviders(
  blockedProviders: unknown,
  enabledNoAuthProviders: unknown,
  ownedProviderIds: Set<string>
): string[] {
  const out = stringList(blockedProviders);
  const seen = new Set(out);
  const enabled = new Set(stringList(enabledNoAuthProviders));
  for (const entry of noAuthProviderEntries) {
    if (noAuthEntryOn(entry, enabled, ownedProviderIds)) continue;
    if (seen.has(entry.id) || (typeof entry.alias === "string" && seen.has(entry.alias))) continue;
    out.push(entry.id);
    seen.add(entry.id);
  }
  return out;
}

/**
 * The owner's switched-on keyless providers after a save. Only an act that names a keyless
 * provider switches it on: `enable` (the Enable button sends exactly the one it enables). A
 * blocked list switches keyless providers OFF when it names them (Disable), and never on: a list
 * that simply lacks them (an old dashboard tab, another program's own list) changes nothing.
 */
export function enabledNoAuthAfterSave(
  nextBlocked: unknown,
  enabledBefore: unknown,
  enable?: unknown
): string[] {
  const next = new Set(stringList(nextBlocked));
  const enabled = new Set(stringList(enabledBefore));
  for (const entry of noAuthProviderEntries) {
    const keys = [entry.id, entry.alias].filter((k): k is string => typeof k === "string");
    if (typeof enable === "string" && keys.includes(enable)) {
      enabled.add(entry.id);
    } else if (keys.some((k) => next.has(k))) {
      for (const k of keys) enabled.delete(k);
    }
  }
  return [...enabled];
}

/** The id and alias of the keyless provider a key names (empty when it names none). */
export function noAuthKeysOf(key: string): string[] {
  const entry = noAuthProviderEntries.find((e) => e.id === key || e.alias === key);
  return entry ? [entry.id, entry.alias].filter((k): k is string => typeof k === "string") : [];
}
