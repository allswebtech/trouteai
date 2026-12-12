import type { FeatureFlagDefinition } from "../featureFlagTypes";

export default {
  key: "TROUTEAI_EMERGENCY_FALLBACK",
  label: "Emergency Fallback",
  description:
    "Off by default. When on, a request that failed for lack of credit is sent once to a free model of another provider; the answer is marked emergency.",
  descriptionI18nKey: "featureFlagTrouteaiEmergencyFallbackDescription",
  category: "runtime",
  defaultValue: "false",
  type: "boolean",
  requiresRestart: false,
  warningLevel: "caution",
} satisfies FeatureFlagDefinition;
