/**
 * Marks TRouteAI's OWN local model-cooldown 429 (open-sse/utils/error.ts
 * modelCooldownResponse). Its body is shaped exactly like CLIProxyAPI's upstream
 * `model_cooldown` 429, which classifies as quota exhaustion, so only this
 * header tells a combo that the cooldown is local and transient.
 */
export const LOCAL_MODEL_COOLDOWN_HEADER = "X-TRouteAI-Local-Cooldown";
