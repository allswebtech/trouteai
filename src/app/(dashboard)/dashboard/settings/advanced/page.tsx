"use client";

import { useTranslations } from "next-intl";
import { PageHeader } from "@trouteai/ui-kit/page-header";
import DebugModeCard from "../components/DebugModeCard";
import LogToolSourcesCard from "../components/LogToolSourcesCard";
import PayloadRulesTab from "../components/PayloadRulesTab";
import RequestLimitsTab from "../components/RequestLimitsTab";
import HeadroomProxyCard from "../components/HeadroomProxyCard";

export default function SettingsAdvancedPage() {
  const tSidebar = useTranslations("sidebar");
  return (
    <div className="space-y-6">
      <PageHeader
        compact
        title={tSidebar("settingsAdvanced")}
        description={tSidebar("settingsAdvancedSubtitle")}
      />
      <DebugModeCard />
      <LogToolSourcesCard />
      <PayloadRulesTab />
      <RequestLimitsTab />
      <HeadroomProxyCard />
    </div>
  );
}
