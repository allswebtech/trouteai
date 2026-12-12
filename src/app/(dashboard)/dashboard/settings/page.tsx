import { redirect } from "next/navigation";

const LEGACY_TAB_ROUTES: Record<string, string> = {
  advanced: "/dashboard/settings/advanced",
  ai: "/dashboard/settings/ai",
  appearance: "/dashboard/settings/appearance",
  featureFlags: "/dashboard/settings/feature-flags",
  "feature-flags": "/dashboard/settings/feature-flags",
  cache: "/dashboard/settings/cache",
  general: "/dashboard/settings/general",
  modalityBridge: "/dashboard/settings/modality-bridge",
  "modality-bridge": "/dashboard/settings/modality-bridge",
  resilience: "/dashboard/settings/resilience",
  routing: "/dashboard/settings/routing",
  security: "/dashboard/settings/security",
  sidebar: "/dashboard/settings/sidebar",
};

type SettingsPageProps = {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

// Only the table's own names: toString or __proto__ would otherwise become the address.
function resolveSettingsRoute(value: string | undefined): string {
  return value && Object.hasOwn(LEGACY_TAB_ROUTES, value)
    ? LEGACY_TAB_ROUTES[value]
    : "/dashboard/settings/general";
}

export default async function SettingsPage({ searchParams }: SettingsPageProps) {
  const params = searchParams ? await searchParams : {};
  const tab = Array.isArray(params.tab) ? params.tab[0] : params.tab;
  redirect(resolveSettingsRoute(tab));
}
