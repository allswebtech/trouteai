import type { useTranslations } from "next-intl";
import { Stat } from "@trouteai/ui-kit/stat";
import { formatTokenHeadline } from "@trouteai/open-sse/config/freeModelCatalog";
import { formatCuratedDate } from "@/app/(dashboard)/dashboard/usage/components/FreeBudgetCard";
import type { FreeTierSummary } from "@/shared/types/freeTierSummary";
import { ActivePromotionsLine } from "./ActivePromotionsLine";

interface FreeTierHeadlineLabels {
  headline: (real: string) => string;
  conditions: (count: number, date: string) => string;
  socialGated: (tokens: string) => string;
  methodTitle: string;
  methodReal: string;
}

export function getFreeTierHeadlineLabels(
  t: ReturnType<typeof useTranslations<"freeBudget">>
): FreeTierHeadlineLabels {
  return {
    headline: (real) => t("live.headline", { real }),
    conditions: (count, date) => t("live.conditions", { count, date }),
    socialGated: (tokens) => t("live.socialGated", { tokens }),
    methodTitle: t("live.methodTitle"),
    methodReal: t("live.methodReal"),
  };
}

type HeadlineSummary = Pick<
  FreeTierSummary,
  "realTokens" | "headlineAsOf" | "headlineProviders" | "socialGatedTokens" | "activePromotions"
>;

/** The one public free-token figure, its conditions and the day it is counted for. */
export function FreeTierHeadline({
  summary,
  labels,
  locale,
}: {
  summary: HeadlineSummary;
  labels: FreeTierHeadlineLabels;
  locale: string;
}) {
  const { realTokens, headlineAsOf, headlineProviders, activePromotions, socialGatedTokens } =
    summary;
  const date = formatCuratedDate(headlineAsOf, locale) || headlineAsOf;

  return (
    <section className="space-y-4 rounded-lg border border-border bg-surface p-4 sm:p-5">
      <div className="max-w-[72ch] space-y-2">
        <Stat
          label={null}
          format="text"
          className="p-0 [&_.ci-stat__label]:hidden [&_.ci-stat__value]:mt-0"
          value={labels.headline(formatTokenHeadline(realTokens))}
        />
        <p className="text-sm text-text-muted">
          {labels.conditions(headlineProviders.length, date)}
        </p>
        <ActivePromotionsLine
          realTokens={realTokens}
          activePromotions={activePromotions ?? null}
          locale={locale}
        />
        {socialGatedTokens > 0 && (
          <p className="text-sm text-text-muted">
            {labels.socialGated(formatTokenHeadline(socialGatedTokens))}
          </p>
        )}
      </div>

      <details className="max-w-[72ch] border-t border-border pt-3 text-sm text-text-muted">
        <summary className="w-fit cursor-pointer font-medium text-text-main">
          {labels.methodTitle}
        </summary>
        <p className="mt-2">{labels.methodReal}</p>
      </details>
    </section>
  );
}
