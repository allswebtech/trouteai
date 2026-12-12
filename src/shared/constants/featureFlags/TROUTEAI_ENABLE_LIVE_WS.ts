import type { FeatureFlagDefinition } from "../featureFlagTypes";

export default {
  key: "TROUTEAI_ENABLE_LIVE_WS",
  label: "Live Dashboard WebSocket",
  description:
    "Real-time dashboard WebSocket (served on the main port at /live-ws; same-origin only). Default: enabled. Set to '0' or 'false' to disable.",
  descriptionI18nKey: "featureFlagTrouteaiEnableLiveWsDescription",
  category: "runtime",
  defaultValue: "true",
  type: "boolean",
  requiresRestart: true,
  warningLevel: "info",
} satisfies FeatureFlagDefinition;
