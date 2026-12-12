import type { FeatureFlagDefinition } from "../featureFlagTypes";

export default {
  key: "TROUTEAI_DISABLE_LOCAL_HEALTHCHECK",
  label: "Disable Local Health Check",
  description: "Disable the local instance health check endpoint",
  descriptionI18nKey: "featureFlagTrouteaiDisableLocalHealthcheckDescription",
  category: "health",
  defaultValue: "false",
  type: "boolean",
  requiresRestart: false,
  warningLevel: "info",
} satisfies FeatureFlagDefinition;
