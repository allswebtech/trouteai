"use client";

import Icon from "@/shared/components/Icon";

import { useTranslations } from "next-intl";
import Link from "next/link";
// Direct module imports, not the "@/shared/components" barrel (it ships the dashboard shell).
import Card from "@/shared/components/Card";
import { TRouteAILockup } from "@/shared/components/TRouteAILogo";

/**
 * Forgot Password Page — the admin password can only be reset on the machine that runs
 * TRouteAI: `trouteai reset-password` (an npm install) or, on SixPanel, the website's
 * Terminal with `DATA_DIR=.trouteai-data npm exec --no -- trouteai reset-password` (a website
 * there has no global command).
 */
function ResetMethod({
  icon,
  title,
  description,
  command,
  hint,
}: {
  icon: string;
  title: string;
  description: string;
  command: string;
  hint: string;
}) {
  return (
    <Card className="mb-4">
      <div className="flex items-start gap-4 p-2">
        <div className="flex items-center justify-center size-10 rounded-lg bg-bg-subtle text-text-muted shrink-0 mt-0.5">
          <Icon name={icon} size={20} />
        </div>
        <div className="flex-1">
          <h2 className="text-lg mb-1">{title}</h2>
          <p className="text-sm text-text-muted mb-3">{description}</p>
          <div className="bg-bg-subtle rounded-lg p-3 mb-3 font-mono text-sm text-text-main border border-border overflow-x-auto">
            <code>{command}</code>
          </div>
          <p className="text-xs text-text-muted">{hint}</p>
        </div>
      </div>
    </Card>
  );
}

export default function ForgotPasswordPage() {
  const t = useTranslations("auth");

  return (
    <div className="min-h-screen flex items-center justify-center p-4">
      <div className="w-full max-w-lg">
        <div className="text-center mb-8">
          <div className="mb-6 flex justify-center">
            <TRouteAILockup />
          </div>
          <h1 className="ci-heading text-3xl mb-2">{t("resetPassword")}</h1>
          <p className="text-text-muted">{t("resetDescription")}</p>
        </div>

        <ResetMethod
          icon="terminal"
          title={t("methodCliTitle")}
          description={t("methodCliDescription")}
          command="trouteai reset-password"
          hint={t("methodCliHint")}
        />
        <ResetMethod
          icon="dns"
          title={t("methodPanelTitle")}
          description={t("methodPanelDescription")}
          command="DATA_DIR=.trouteai-data npm exec --no -- trouteai reset-password"
          hint={t("methodPanelHint")}
        />

        <div className="text-center mt-6">
          <Link
            href="/login"
            className="text-sm text-primary hover:underline inline-flex items-center gap-1"
          >
            <Icon name="arrow_back" size={16} />
            {t("backToLogin")}
          </Link>
        </div>
      </div>
    </div>
  );
}
