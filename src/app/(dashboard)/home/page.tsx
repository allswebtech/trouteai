import path from "path";
import { getMachineId } from "@/shared/utils/machine";
import { resolveDataDir } from "@/lib/dataPaths";
import { loadHomeSettings } from "./loadHomeSettings";
import HomePageClient from "../dashboard/HomePageClient";
import BootstrapBanner from "../dashboard/BootstrapBanner";
import FirstRunReadinessCard from "../dashboard/FirstRunReadinessCard";
import HomePageHeader from "./HomePageHeader";
import HomeSystemMetricsCards from "./HomeSystemMetricsCards";
import UnpricedUsageBanner from "../dashboard/UnpricedUsageBanner";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  // Settings failures degrade to defaults here (display-only) — see loadHomeSettings.
  const [settings, machineId] = await Promise.all([loadHomeSettings(), getMachineId()]);
  const isBootstrapped = process.env.TROUTEAI_BOOTSTRAPPED === "true";
  // The generated secrets live in <DATA_DIR>/server.env (scripts/build/bootstrap-env.mjs).
  const envFilePath = isBootstrapped ? path.join(resolveDataDir(), "server.env") : undefined;
  return (
    <>
      <HomePageHeader />
      {isBootstrapped && <BootstrapBanner envFilePath={envFilePath} />}
      <FirstRunReadinessCard setupComplete={Boolean(settings.setupComplete)} />
      <UnpricedUsageBanner />
      <div className="mb-4">
        <HomeSystemMetricsCards />
      </div>
      <HomePageClient machineId={machineId} />
    </>
  );
}
