"use client";

// global-error replaces the root layout and does not inherit its global styles, fonts or
// theme (Next.js docs): the kit lockup and button need the stylesheet imported here, and the
// theme is applied below from the same `theme` store the layout's pre-hydration
// script reads.
import "./globals.css";
import { NextIntlClientProvider, useTranslations } from "next-intl";
import { useEffect, useState } from "react";
// Kit button straight from its module (no <Icon>/iconMap): this chunk ships on every page.
import { Button, buttonVariants } from "@trouteai/ui-kit/button";
import { DEFAULT_LOCALE } from "@/i18n/config";
import { TRouteAILockup } from "@/shared/components/TRouteAILogo";
import { EDITIONS_APPEARANCE_VALUE } from "@/shared/constants/appearancePalette";

/**
 * Global Error Page — FASE-04 Error Handling
 *
 * Root-level error boundary for unrecoverable errors.
 * This is the last resort — catches errors that the per-page
 * error.js boundaries don't handle.
 *
 * NOTE: this module must never statically import a full locale catalog
 * (`@/i18n/messages/en.json` is ~770 KB). Next.js includes the root
 * global-error chunk in the initial HTML of EVERY page, so a static import
 * ships the whole English catalog on every route. Only the handful of
 * `publicSystem.globalError` strings are needed up front — they live below
 * as `FALLBACK_EN_GLOBAL_ERROR`, the same words as en.json's. The dashboard is English
 * only, so no other catalog is loaded.
 */

const FALLBACK_EN_GLOBAL_ERROR = {
  title: "Something went wrong",
  description: "An unexpected error occurred. This has been logged and our team will investigate.",
  detailsAriaLabel: "Error details",
  retryAriaLabel: "Retry loading the page",
  tryAgain: "Try Again",
  statusAriaLabel: "Open system status",
  systemStatus: "System Status",
} as const;

const FALLBACK_EN_MESSAGES = {
  publicSystem: { globalError: { ...FALLBACK_EN_GLOBAL_ERROR } },
};

interface GlobalErrorProps {
  error: Error & { digest?: string };
  reset: () => void;
}

/** Same resolution as THEME_BOOT_SCRIPT (persisted store → system). */
function getStoredDark(): boolean {
  try {
    const stored = localStorage.getItem("theme");
    const parsed = stored ? JSON.parse(stored) : null;
    const theme = parsed?.state?.theme || "system";
    return (
      theme === "dark" ||
      (theme === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches)
    );
  } catch {
    return false;
  }
}

function GlobalErrorContent({ error, reset }: GlobalErrorProps) {
  const t = useTranslations("publicSystem");

  return (
    <main
      role="alert"
      aria-live="assertive"
      className="flex w-full max-w-lg flex-col items-center"
      aria-labelledby="global-error-title"
    >
      <div className="mb-6 flex justify-center">
        <TRouteAILockup />
      </div>
      <h1 id="global-error-title" className="ci-heading mb-2 text-2xl">
        {t("globalError.title")}
      </h1>
      <p className="mb-6 max-w-[400px] text-[15px] leading-relaxed text-text-muted">
        {t("globalError.description")}
      </p>
      {process.env.NODE_ENV === "development" && error?.message && (
        <pre
          className="mb-6 max-w-[600px] overflow-auto rounded-lg border border-error/30 bg-error-bg p-4 text-left text-xs text-error"
          aria-label={t("globalError.detailsAriaLabel")}
        >
          {error.message}
        </pre>
      )}
      <div className="flex flex-col gap-3 sm:flex-row">
        <Button size="lg" onClick={reset} aria-label={t("globalError.retryAriaLabel")}>
          {t("globalError.tryAgain")}
        </Button>
        <a
          href="/status"
          className={buttonVariants({ variant: "outline", size: "lg" })}
          aria-label={t("globalError.statusAriaLabel")}
        >
          {t("globalError.systemStatus")}
        </a>
      </div>
    </main>
  );
}

export default function GlobalError({ error, reset }: GlobalErrorProps) {
  const [dark, setDark] = useState(false);

  useEffect(() => {
    void (async () => {
      await Promise.resolve();
      setDark(getStoredDark());
    })();
  }, []);

  return (
    <html
      lang={DEFAULT_LOCALE}
      className={dark ? "ci-theme ci-scrollbars dark" : "ci-theme ci-scrollbars"}
      data-theme={dark ? "dark" : "light"}
      data-ci-appearance={EDITIONS_APPEARANCE_VALUE}
      style={{ colorScheme: dark ? "dark" : "light" }}
      suppressHydrationWarning
    >
      <body className="m-0 flex min-h-screen flex-col items-center justify-center bg-bg p-6 text-center font-sans text-text-main antialiased">
        <NextIntlClientProvider locale={DEFAULT_LOCALE} messages={FALLBACK_EN_MESSAGES}>
          <GlobalErrorContent error={error} reset={reset} />
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
