import { useTranslations } from "next-intl";
import { formatCuratedDate } from "@/app/(dashboard)/dashboard/usage/components/FreeBudgetCard";
import type { FreeTierSummarySource } from "@/shared/types/freeTierSummary";

/** When the free-tier catalog shipped with this release was made. */
export function FreeTierSourceLine({
  source,
  locale,
}: {
  source: FreeTierSummarySource;
  locale: string;
}) {
  const t = useTranslations("freeBudget");
  const date = source.generatedAt && formatCuratedDate(source.generatedAt, locale);
  return (
    <p className="text-sm text-text-muted">
      {date ? t("live.sourceRelease", { date }) : t("live.sourceReleaseUnknown")}
    </p>
  );
}
