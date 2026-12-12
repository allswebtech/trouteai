import type { FeatureFlagDefinition } from "../featureFlagTypes";

export default {
  key: "INJECTION_GUARD_MODE",
  label: "Injection Guard Mode",
  description: "Set the prompt injection guard mode",
  descriptionI18nKey: "featureFlagInjectionGuardModeDescription",
  category: "security",
  // The mode the guard runs in when nothing is set (src/lib/guardrails/promptInjection.ts).
  defaultValue: "warn",
  type: "enum",
  enumValues: ["off", "warn", "block", "redact"],
  requiresRestart: false,
  warningLevel: "info",
} satisfies FeatureFlagDefinition;
