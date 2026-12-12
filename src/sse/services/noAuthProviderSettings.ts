import { getCachedSettings } from "@/lib/db/readCache";
import { getProviderConnections } from "@/lib/db/providers";
import { getProviderById } from "@/shared/constants/providers";
import { isProviderBlockedByIdOrAlias } from "@/shared/utils/noAuthProviders";
import { getNoAuthHydrationProviderIds } from "./noAuthProviderSiblings";
import * as log from "../utils/logger";

export async function isNoAuthProviderBlockedBySettings(providerId: string): Promise<boolean> {
  try {
    const settings = await getCachedSettings();
    return isProviderBlockedByIdOrAlias(providerId, settings.blockedProviders);
  } catch (error) {
    log.warn(
      "AUTH",
      `Could not read blocked provider settings for ${providerId}: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    return false;
  }
}

/**
 * Per-provider opt-out of the anonymous (no-auth) credential fallback. Only for API-key gateway
 * providers whose fallback comes from `anonymousFallback: true` on the provider definition (e.g.
 * opencode-go, opencode-zen). Keyless providers (NOAUTH_PROVIDERS / WEB_COOKIE_PROVIDERS) are not
 * matched here: for them the anonymous credential is the only one, and `blockedProviders` or the
 * switch below turns them off. A settings-read error returns false (the fallback keeps working).
 */
export async function isAnonymousFallbackDisabledBySettings(providerId: string): Promise<boolean> {
  try {
    const settings = await getCachedSettings();
    return isProviderBlockedByIdOrAlias(providerId, settings.noAuthFallbackDisabledProviders);
  } catch (error) {
    log.warn(
      "AUTH",
      `Could not read no-auth fallback disabled settings for ${providerId}: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    return false;
  }
}

/**
 * Whether the owner switched a keyless provider on by an act of their own: it is not blocked,
 * and either the owner enabled it in the dashboard (settings.enabledNoAuthProviders) or added
 * an account row for it (or for the no-auth provider it shares its endpoint with). With nothing
 * of the owner's it is off: no request goes to a service the owner never chose.
 */
export async function isNoAuthProviderSwitchedOn(providerId: string): Promise<boolean> {
  try {
    const settings = await getCachedSettings();
    const ids = getNoAuthHydrationProviderIds(providerId);
    if (ids.some((id) => isProviderBlockedByIdOrAlias(id, settings.blockedProviders))) {
      return false;
    }
    const enabled = Array.isArray(settings.enabledNoAuthProviders)
      ? (settings.enabledNoAuthProviders as unknown[]).filter(
          (v): v is string => typeof v === "string"
        )
      : [];
    for (const id of ids) {
      const alias = (getProviderById(id) as { alias?: string } | undefined)?.alias;
      if (enabled.includes(id) || (typeof alias === "string" && enabled.includes(alias))) {
        return true;
      }
    }
    for (const id of ids) {
      const rows = await getProviderConnections({ provider: id });
      if (Array.isArray(rows) && rows.some((r) => (r as { isActive?: unknown }).isActive !== false)) {
        return true;
      }
    }
    return false;
  } catch (error) {
    log.warn(
      "AUTH",
      `Could not read whether ${providerId} is switched on: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    return false;
  }
}

/**
 * Once, on the first start of a version with the switch: keyless providers an existing combo
 * of the owner already names count as switched on, so
 * an update does not stop a combo the owner built. Nothing else is switched on.
 */
export async function seedEnabledNoAuthProvidersFromCombos(): Promise<string[] | null> {
  const { getSettings, updateSettings } = await import("@/lib/db/settings");
  const settings = (await getSettings()) as Record<string, unknown>;
  if (Array.isArray(settings.enabledNoAuthProviders)) return null;
  const { getCombos } = await import("@/lib/db/combos");
  const { NOAUTH_PROVIDERS } = await import("@/shared/constants/providers");
  const entries = Object.values(NOAUTH_PROVIDERS) as Array<{ id: string; alias?: string }>;
  const enabled = new Set<string>();
  const combos = ((await getCombos()) as Array<{ models?: unknown[] }>) || [];
  for (const combo of combos) {
    for (const m of Array.isArray(combo?.models) ? combo.models : []) {
      const name =
        typeof m === "string" ? m : typeof (m as { model?: unknown })?.model === "string"
          ? String((m as { model: string }).model)
          : "";
      const prefix = name.includes("/") ? name.slice(0, name.indexOf("/")) : "";
      if (!prefix) continue;
      const entry = entries.find((e) => e.id === prefix || e.alias === prefix);
      if (entry) enabled.add(entry.id);
      const def = getProviderById(prefix) as { id?: string; anonymousFallback?: boolean } | undefined;
      if (def?.anonymousFallback === true && typeof def.id === "string") enabled.add(def.id);
    }
  }
  await updateSettings({ enabledNoAuthProviders: [...enabled] });
  return [...enabled];
}
