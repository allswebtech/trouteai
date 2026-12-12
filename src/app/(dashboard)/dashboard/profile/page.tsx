"use client";

import { useTranslations } from "next-intl";
import { PageHeader } from "@trouteai/ui-kit/page-header";
import PasskeysCard from "./components/PasskeysCard";

export default function ProfilePage() {
  const t = useTranslations("common");

  return (
    <div className="flex flex-col gap-6">
      {/* Kit PageHeader (its own h1): the shell drops its title while a .ci-page-header is
          mounted, so the page has one "Profile" heading. */}
      <PageHeader compact title={t("profile")} />
      <PasskeysCard />
    </div>
  );
}
