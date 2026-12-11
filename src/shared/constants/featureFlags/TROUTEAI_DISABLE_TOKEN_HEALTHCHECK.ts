import type { FeatureFlagDefinition } from "../featureFlagTypes";

export default {
  key: "TROUTEAI_DISABLE_TOKEN_HEALTHCHECK",
  label: "Disable Token Health Check",
  description: "Disable the token validation health check",
  descriptionI18nKey: "featureFlagTrouteaiDisableTokenHealthcheckDescription",
  category: "health",
  defaultValue: "false",
  type: "boolean",
  requiresRestart: false,
  warningLevel: "info",
} satisfies FeatureFlagDefinition;
