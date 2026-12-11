"use client";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { PageHeader } from "@trouteai/ui-kit/page-header";
import FreeBudgetCard, {
  FreeBudgetPlaceholder,
} from "@/app/(dashboard)/dashboard/usage/components/FreeBudgetCard";
import type { FreeTierSummary } from "@/shared/types/freeTierSummary";
import { FreeTierHeadline, getFreeTierHeadlineLabels } from "./FreeTierHeadline";
import { FreeTierSourceLine } from "./FreeTierSourceLine";

async function loadSummary(signal: AbortSignal): Promise<FreeTierSummary> {
  const response = await fetch("/api/free-tier/summary", { signal, cache: "no-store" });
  if (!response.ok) throw new Error("Could not load the free-tier summary");
  const summary: FreeTierSummary | null = await response.json();
  if (!summary) throw new Error("The free-tier summary is empty");
  return summary;
}

export default function FreeTiersPage() {
  const tSidebar = useTranslations("sidebar");
  const t = useTranslations("freeBudget");
  const [snapshot, setSnapshot] = useState<FreeTierSummary | "error" | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    loadSummary(signal)
      .then((summary) => {
        if (!signal.aborted) setSnapshot(summary);
      })
      .catch(() => {
        // A refresh can fail while a previously loaded catalog is still usable.
        if (!signal.aborted) setSnapshot((previous) => previous ?? "error");
      });
    return () => controller.abort();
  }, [loadAttempt]);

  function retry() {
    setSnapshot(null);
    setLoadAttempt((attempt) => attempt + 1);
  }

  return (
    <div className="flex flex-col gap-4">
      <PageHeader compact title={tSidebar("costsFreeTiers")} />
      {snapshot && snapshot !== "error" ? (
        <FreeTiersContent summary={snapshot} />
      ) : (
        <FreeBudgetPlaceholder
          state={snapshot === "error" ? "error" : "loading"}
          labels={{ loading: t("loading"), loadFailed: t("loadFailed"), retry: t("retry") }}
          onRetry={retry}
        />
      )}
    </div>
  );
}

function FreeTiersContent({ summary }: { summary: FreeTierSummary }) {
  const t = useTranslations("freeBudget");
  const locale = useLocale();

  return (
    <>
      <FreeTierSourceLine source={summary.source} locale={locale} />
      <FreeTierHeadline summary={summary} locale={locale} labels={getFreeTierHeadlineLabels(t)} />
      <p className="text-sm text-text-muted">{t("live.decideNote")}</p>
      <FreeBudgetCard data={summary} />
    </>
  );
}
