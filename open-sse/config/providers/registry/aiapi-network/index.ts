import type { RegistryEntry } from "../../shared.ts";
import { buildOpenAiCompatibleRegistryEntry } from "../../shared.ts";

export const aiapiNetworkProvider: RegistryEntry = buildOpenAiCompatibleRegistryEntry({
  id: "aiapi-network",
  alias: "aiapi-network",
  baseUrl: "https://api.aiapi.network/v1/chat/completions",
  modelsUrl: "https://api.aiapi.network/v1/models",
  models: [],
  passthroughModels: true,
});
