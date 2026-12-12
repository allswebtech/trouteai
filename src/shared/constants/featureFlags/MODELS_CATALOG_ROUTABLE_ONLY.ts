import type { FeatureFlagDefinition } from "../featureFlagTypes";

export default {
  key: "MODELS_CATALOG_ROUTABLE_ONLY",
  label: "Model List: Only Usable Models",
  description:
    "List a model or combo in /v1/models only when a request for it can be served now: a switched-on step, a switched-on model and an account that is not disabled, expired or out of credit. Turn off to list everything that is configured, as before. The dashboard always shows everything.",
  descriptionI18nKey: "settings.featureFlags.modelsCatalogRoutableOnly",
  category: "runtime",
  defaultValue: "true",
  type: "boolean",
  requiresRestart: false,
  warningLevel: "info",
} satisfies FeatureFlagDefinition;
