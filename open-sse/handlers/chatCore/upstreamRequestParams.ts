/**
 * chatCore upstream request-parameter normalization (chatCore god-file decomposition, slice 2).
 *
 * Extracted byte-identically from handleChatCore, after the tool-calling capability check:
 * reconcile `max_tokens` / `max_completion_tokens` with what the model accepts,
 * strip `store` where the target rejects it, drop `stream_options` for OpenAI Responses
 * upstreams, and clamp the output-token fields to the provider's API cap. Every step
 * mutates the translated body in place, exactly as the inline block did. The handler evaluates
 * supportsMaxTokens() (src/lib/modelCapabilities) at the same point and passes the answer in, so
 * this engine leaf takes no new open-sse → src import edge.
 */

import { PROVIDER_MAX_TOKENS } from "../../config/constants.ts";
import { getRegistryEntry } from "../../config/providerRegistry.ts";
import { FORMATS } from "../../translator/formats.ts";
import { stripStore } from "./agentRouterProtocol.ts";

type LoggerLike = { debug?: (...args: unknown[]) => void } | null | undefined;

/** The catalog's output-token limit of one model of a provider (ids with dots match dashes). */
function catalogMaxOutputTokens(provider: string, modelId: string): number | undefined {
  const wanted = modelId.replace(/\[1m\]$/i, "").replace(/\./g, "-");
  const found = (getRegistryEntry(provider)?.models ?? []).find(
    (m) => m.id.replace(/\./g, "-") === wanted
  ) as { maxOutputTokens?: unknown } | undefined;
  return typeof found?.maxOutputTokens === "number" && found.maxOutputTokens > 0
    ? found.maxOutputTokens
    : undefined;
}

export function normalizeUpstreamRequestParams({
  translatedBody,
  modelSupportsMaxTokens,
  provider,
  model,
  targetFormat,
  providerSpecificData,
  log,
}: {
  translatedBody: Record<string, unknown>;
  modelSupportsMaxTokens: boolean;
  provider: string;
  model: string;
  targetFormat: string;
  providerSpecificData: Record<string, unknown> | null | undefined;
  log?: LoggerLike;
}): void {
  // Anthropic Messages requires max_tokens regardless of model capability metadata.
  // Rename only for other targets when max_tokens is unsupported.
  if (!modelSupportsMaxTokens && targetFormat !== FORMATS.CLAUDE) {
    if (translatedBody.max_tokens !== undefined) {
      if (translatedBody.max_completion_tokens === undefined) {
        translatedBody.max_completion_tokens = translatedBody.max_tokens;
      }
      delete translatedBody.max_tokens;
      log?.debug?.("PARAMS", `Renamed max_tokens to max_completion_tokens for ${model}`);
    }
  } else if (
    (modelSupportsMaxTokens || targetFormat === FORMATS.CLAUDE) &&
    translatedBody.max_completion_tokens !== undefined
  ) {
    // Symmetric case: some providers/models (e.g. Volcengine Ark /
    // DeepSeek) only document the legacy `max_tokens` field and silently
    // ignore an unrecognized `max_completion_tokens`, so a client sending the
    // newer field alone would have it dropped upstream with no cap applied.
    if (translatedBody.max_tokens === undefined) {
      translatedBody.max_tokens = translatedBody.max_completion_tokens;
    }
    delete translatedBody.max_completion_tokens;
    log?.debug?.("PARAMS", `Renamed max_completion_tokens to max_tokens for ${model}`);
  }

  stripStore(translatedBody, provider, targetFormat, providerSpecificData);

  // Chat clients may send stream_options.include_usage, but OpenAI Responses
  // upstreams (including Azure AI Foundry /responses) reject stream_options.
  if (
    provider !== "codex" &&
    targetFormat === FORMATS.OPENAI_RESPONSES &&
    "stream_options" in translatedBody
  ) {
    delete translatedBody.stream_options;
  }

  // Provider-specific max_tokens caps
  // Some providers reject requests when max_tokens exceeds their API limit.
  // Cap before sending to avoid upstream HTTP 400 errors.
  // An Anthropic API key: the model catalog's own output limit for that model, or no cap (the
  // service judges); a fixed number made 128000 into 65536 while a subscription kept 128000.
  const providerCap =
    provider === "anthropic"
      ? catalogMaxOutputTokens(provider, String(translatedBody.model ?? model ?? ""))
      : PROVIDER_MAX_TOKENS[provider];
  if (providerCap) {
    for (const field of ["max_tokens", "max_completion_tokens"] as const) {
      if (typeof translatedBody[field] === "number" && translatedBody[field] > providerCap) {
        log?.debug?.(
          "PARAMS",
          `Capping ${field} from ${translatedBody[field]} to ${providerCap} for ${provider}`
        );
        translatedBody[field] = providerCap;
      }
    }
  }
}
