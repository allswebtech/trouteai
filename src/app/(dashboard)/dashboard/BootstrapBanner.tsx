"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Alert } from "@trouteai/ui-kit/alert";
import Icon from "@/shared/components/Icon";

/**
 * Shown when TRouteAI was started with auto-generated secrets (zero-config mode).
 * The banner is dismissable and persists only for the current session.
 * The server passes the real path of the secrets file; the guess is only a fallback.
 */
export default function BootstrapBanner({ envFilePath }: { envFilePath?: string }) {
  const t = useTranslations("common");
  const [dismissed, setDismissed] = useState(false);

  if (dismissed) return null;

  const dataDir =
    envFilePath ||
    (typeof navigator !== "undefined" && navigator.platform?.startsWith("Win")
      ? "%APPDATA%\\trouteai\\server.env"
      : "~/.trouteai/server.env");

  return (
    <Alert
      variant="warning"
      role="alert"
      className="mb-4"
      icon={<Icon name="warning" size={18} />}
      title={t("zeroConfigBannerTitle")}
      description={t.rich("zeroConfigBannerBody", {
        dataDir,
        code: (chunks) => (
          <code className="font-mono bg-warning/15 px-1 rounded text-xs">{chunks}</code>
        ),
      })}
      dismissLabel={t("bootstrapBannerDismiss")}
      onDismiss={() => setDismissed(true)}
    />
  );
}
