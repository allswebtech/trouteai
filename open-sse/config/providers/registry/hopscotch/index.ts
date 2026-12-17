import type { RegistryEntry } from "../../shared.ts";
import { buildOpenAiCompatibleRegistryEntry } from "../../shared.ts";

export const hopscotchProvider: RegistryEntry = buildOpenAiCompatibleRegistryEntry({
  id: "hopscotch",
  alias: "hopscotch",
  baseUrl: "https://api.hopscotchlabs.ai/v1/chat/completions",
  modelsUrl: "https://api.hopscotchlabs.ai/v1/models",
  models: [],
  passthroughModels: true,
});
