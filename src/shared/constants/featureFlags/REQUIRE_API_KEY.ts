import type { FeatureFlagDefinition } from "../featureFlagTypes";

export default {
  key: "REQUIRE_API_KEY",
  label: "Require API Key",
  description: "Require an API key for all incoming requests",
  descriptionI18nKey: "featureFlagRequireApiKeyDescription",
  category: "security",
  defaultValue: "true",
  type: "boolean",
  requiresRestart: false,
  warningLevel: "caution",
} satisfies FeatureFlagDefinition;
