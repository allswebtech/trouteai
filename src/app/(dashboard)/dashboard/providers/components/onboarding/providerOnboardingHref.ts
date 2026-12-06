import type { OnboardingConnection } from "./providerOnboardingApi";

export interface OnboardingSummaryAction {
  href: string | null;
  label: string;
}

/**
 * Minimum surface area required to compute the dashboard details href.
 * Accepts either a full {@link OnboardingConnection} or any partial that
 * exposes the provider id under `provider`.
 */
export type HrefConnection = Pick<OnboardingConnection, "id"> & {
  provider?: string;
};

/**
 * Build the "open provider details" link target for the onboarding wizard
 * success card. The dashboard detail route /dashboard/providers/[id] reads
 * [id] as a provider id (a catalog id such as "openai", or a compatible node
 * id), the same id the providers list links to; a connection's own id there
 * shows "Provider not found".
 *
 * Returns `null` if no provider id is present so callers can hide the action
 * entirely rather than linking to a page that cannot load.
 */
export function buildProviderDetailsHref(
  connection: HrefConnection | null | undefined
): string | null {
  const provider = connection?.provider?.trim();
  if (!provider) return null;
  return `/dashboard/providers/${encodeURIComponent(provider)}`;
}
