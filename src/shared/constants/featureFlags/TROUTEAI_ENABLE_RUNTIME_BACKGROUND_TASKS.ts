import type { FeatureFlagDefinition } from "../featureFlagTypes";

export default {
  key: "TROUTEAI_ENABLE_RUNTIME_BACKGROUND_TASKS",
  label: "Runtime Background Tasks",
  description: "Enable background task processing at runtime",
  descriptionI18nKey: "featureFlagTrouteaiEnableRuntimeBackgroundTasksDescription",
  category: "runtime",
  defaultValue: "false",
  type: "boolean",
  requiresRestart: false,
  warningLevel: "info",
} satisfies FeatureFlagDefinition;
