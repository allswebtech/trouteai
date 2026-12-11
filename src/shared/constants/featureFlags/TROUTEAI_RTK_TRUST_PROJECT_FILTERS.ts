import type { FeatureFlagDefinition } from "../featureFlagTypes";

export default {
  key: "TROUTEAI_RTK_TRUST_PROJECT_FILTERS",
  label: "RTK Trust Project Filters",
  description: "Trust project-level filters from RTK without validation",
  descriptionI18nKey: "featureFlagTrouteaiRtkTrustProjectFiltersDescription",
  category: "runtime",
  defaultValue: "false",
  type: "boolean",
  requiresRestart: false,
  warningLevel: "caution",
} satisfies FeatureFlagDefinition;
