/**
 * Model Deprecation Auto-Forward — Feature 2
 *
 * Maps other spellings of a model to the id the provider uses, and (only when the user turns it
 * on) retired model ids to their successors.
 *
 * Supports both built-in aliases (static) and custom aliases (persisted via Settings API).
 */

import { hasKnownProviderModel } from "./model.ts";
import {
  isRetiredModelSuccessorsEnabled,
  setRetiredModelSuccessorsEnabled,
} from "./retiredModelSuccessors.ts";

export { isRetiredModelSuccessorsEnabled, setRetiredModelSuccessorsEnabled };

// ── Built-in aliases ────────────────────────────────────────────────────────
// Two kinds, kept apart on purpose:
//
// SPELLINGS name the SAME model another way (a provider's own path, a short name for the
// provider's id, a preview id for its released id). They are not a swap and always apply.
//
// SUCCESSORS answer a retired or older model's name with a DIFFERENT, newer model. That is a
// swap, so they apply only when the user turned on "answer retired model names with their
// successor" (setting `answerRetiredModelsWithSuccessor`). Off, the name goes to the provider as
// sent and the client gets the provider's real answer.
const BUILT_IN_SPELLINGS: Record<string, string> = {
  // Kimi/Moonshot: Fireworks long-path and short names of the same models
  "accounts/fireworks/models/kimi-k2p5": "moonshotai/Kimi-K2.5",
  "fireworks/accounts/fireworks/models/kimi-k2p5": "moonshotai/Kimi-K2.5",
  "kimi-k2p5": "moonshotai/Kimi-K2.5",
  "accounts/fireworks/models/kimi-k2": "moonshotai/Kimi-K2",
  "fireworks/accounts/fireworks/models/kimi-k2": "moonshotai/Kimi-K2",
  "kimi-k2": "moonshotai/Kimi-K2",

  // Qwen — preview-only providers (bailian-coding-plan, qoder, qwen-cloud-token-plan)
  // still serve the model solely under the `-preview` id; without this rewrite the
  // bare id missed MODEL_SPECS there and the context preflight fell back to
  // contextManager's `default: 128000`. Providers that list the GA id as-is
  // (alibaba, qwen-cloud, kilocode, clinepass, xkiro, opencode-go) are
  // exempted by the provider-aware check in resolveModelAlias.
  "qwen3.8-max": "qwen3.8-max-preview",

  // Mistral short names for the provider's own "latest" ids
  "mistral-large": "mistral-large-latest",
  "mistral-small": "mistral-small-latest",
  codestral: "codestral-latest",

  // Llama short name for the provider id of the same model
  "llama-3.3": "llama-3.3-70b-versatile",
};

const BUILT_IN_SUCCESSORS: Record<string, string> = {
  // Gemini legacy → current
  "gemini-pro": "gemini-2.5-pro",
  "gemini-pro-vision": "gemini-2.5-pro",
  "gemini-1.5-pro": "gemini-2.5-pro",
  "gemini-1.5-flash": "gemini-2.5-flash",
  "gemini-1.0-pro": "gemini-2.5-pro",
  "gemini-2.0-flash": "gemini-2.5-flash",
  "gemini-2.0-flash-lite": "gemini-3.1-flash-lite",
  // a preview answered by the released model: not guaranteed to be the same weights
  "gemini-3.1-flash-lite-preview": "gemini-3.1-flash-lite",
  // The catalog spells these with hyphens ("gemini-3-1-pro-high"); the dotted
  // forms are not routable ids, so the rewrite used to guarantee a 404.
  "gemini-3-pro-high": "gemini-3-1-pro-high",
  "gemini-3-pro-low": "gemini-3-1-pro-low",
  // Retired free Gemma (was in the gemini-free pool) → current gemini-free model
  "gemma-4": "gemini-3.1-flash-lite",

  // Claude legacy → current: the replacements Anthropic publishes on its deprecations page
  // (an older target, itself retired, made every rewrite land on a model no longer served).
  "claude-3-opus-20240229": "claude-opus-4-8",
  "claude-3-sonnet-20240229": "claude-sonnet-4-6",
  "claude-3-haiku-20240307": "claude-haiku-4-5-20251001",
  "claude-3-5-sonnet-latest": "claude-sonnet-4-6",
  "claude-3-5-haiku-latest": "claude-haiku-4-5-20251001",

  // OpenCode Zen rotated its free DeepSeek snapshot on 2026-10-18: the upstream
  // catalog now serves `deepseek-v4.1-flash-free` and rejects the old id with
  // `400 Model is unavailable`.
  "deepseek-v4-flash-free": "deepseek-v4.1-flash-free",

  // OpenCode Zen deprecated its free MiMo V2.5 snapshot on 2026-10-21: the
  // upstream answers the old id with `410 Model mimo-v2.5-free has been
  // deprecated. Use mimo-v2.6-flash-free instead.`
  "mimo-v2.5-free": "mimo-v2.6-flash-free",

  // codestral-2405 was retired; its successor is a newer release
  "codestral-2405": "codestral-2508",

  // Llama 3 answered by newer Llama models (llama3-8b-8192 is no longer served by Groq;
  // llama-3.1-8b-instant is the replacement Groq names)
  "llama-3-70b": "llama-3.3-70b-versatile",
  "llama-3-8b": "llama-3.1-8b-instant",

  // Agnes 1.5 Flash: marked deprecated, no longer listed by the provider's /v1/models
  "agnes-1.5-flash": "agnes-3.0-flash",
};

function activeBuiltInAliases(): Record<string, string> {
  return isRetiredModelSuccessorsEnabled()
    ? { ...BUILT_IN_SPELLINGS, ...BUILT_IN_SUCCESSORS }
    : { ...BUILT_IN_SPELLINGS };
}

// ── Custom Aliases (persisted via Settings API) ─────────────────────────────
//
// Backed by globalThis so the singleton store is shared across the SEPARATE webpack
// module graphs Next.js builds for `instrumentation.ts` (boot-time hydration via
// applyRuntimeSettings → setCustomAliases) and the app-route `GET /api/settings/model-aliases`.
// A plain module-level `let` is DUPLICATED per graph, so startup hydration lands on the
// instrumentation graph's copy while the API route reads an empty copy — the exact
// symptom patched at the route layer. Migrating the store to globalThis fixes the
// root cause (both instances read/write one store), mirroring the pattern already
// applied to thinkingBudget.ts and backgroundTaskDetector.ts (and systemPrompt.ts).
const CUSTOM_ALIASES_GLOBAL_KEY = "__trouteai_customAliases__";
const _aliasStore = globalThis as unknown as Record<string, Record<string, string> | undefined>;

function customAliases(): Record<string, string> {
  if (!_aliasStore[CUSTOM_ALIASES_GLOBAL_KEY]) {
    _aliasStore[CUSTOM_ALIASES_GLOBAL_KEY] = {};
  }
  return _aliasStore[CUSTOM_ALIASES_GLOBAL_KEY]!;
}

/**
 * Set custom aliases (called from settings API or startup).
 */
export function setCustomAliases(aliases: Record<string, string>): void {
  _aliasStore[CUSTOM_ALIASES_GLOBAL_KEY] = { ...aliases };
}

/**
 * Get current custom aliases.
 */
export function getCustomAliases(): Record<string, string> {
  return { ...customAliases() };
}

/**
 * Get the full alias map (built-in + custom).
 * Custom aliases take precedence over built-in.
 */
export function getAllAliases(): Record<string, string> {
  return { ...activeBuiltInAliases(), ...customAliases() };
}

/**
 * Resolve a model alias to its current ID.
 * Custom aliases override built-in ones.
 *
 * The table is GLOBAL but the catalog is not: `kimi-k2`, `gemini-2.0-flash` and friends
 * are still served under their original id by some aggregators, and rewriting them there
 * turns a working request into a 404. So when the caller knows which provider will serve
 * the request, a provider that lists the id as-is wins over the alias table.
 * Callers with no provider in hand keep the previous unconditional behaviour.
 *
 * @param {string} modelId - The model ID to resolve
 * @param {string | null} [provider] - Provider (id or alias) that will serve the request
 * @returns {string} The resolved model ID, or the original if not deprecated
 */
export function resolveModelAlias(modelId: string, provider?: string | null): string {
  return resolveModelAliasWithKind(modelId, provider).model;
}

export type ModelAliasKind = "custom" | "successor" | "spelling" | null;

/**
 * Resolve an alias and say which kind answered: the user's own (`custom`), a built-in successor
 * (a different model, only when switched on), or a built-in spelling of the same model.
 */
export function resolveModelAliasWithKind(
  modelId: string,
  provider?: string | null
): {
  model: string;
  kind: ModelAliasKind;
} {
  if (!modelId) return { model: modelId, kind: null };

  // Check custom aliases first (higher priority). An operator-authored alias is an
  // explicit instruction, so it applies even when the provider serves the source id.
  const custom = customAliases();
  if (Object.prototype.hasOwnProperty.call(custom, modelId) && custom[modelId]) {
    return { model: custom[modelId], kind: "custom" };
  }

  let builtIn: { model: string; kind: ModelAliasKind } | null = null;
  if (Object.prototype.hasOwnProperty.call(BUILT_IN_SPELLINGS, modelId)) {
    builtIn = { model: BUILT_IN_SPELLINGS[modelId], kind: "spelling" };
  } else if (
    isRetiredModelSuccessorsEnabled() &&
    Object.prototype.hasOwnProperty.call(BUILT_IN_SUCCESSORS, modelId)
  ) {
    builtIn = { model: BUILT_IN_SUCCESSORS[modelId], kind: "successor" };
  }
  if (!builtIn) return { model: modelId, kind: null };

  // The provider serves this id itself — nothing is deprecated from its point of view.
  if (provider && hasKnownProviderModel(provider, modelId)) return { model: modelId, kind: null };

  return builtIn;
}

/**
 * Get a deprecation notice if the model is deprecated.
 *
 * @param {string} modelId - The model ID to check
 * @returns {string | null} Deprecation message or null if not deprecated
 */
export function getDeprecationNotice(modelId: string): string | null {
  if (!modelId) return null;

  const resolved = resolveModelAlias(modelId);
  if (resolved === modelId) return null;

  return `Model "${modelId}" is deprecated. Forwarding to "${resolved}".`;
}

/**
 * Check if a model is deprecated.
 */
export function isDeprecated(modelId: string): boolean {
  return getDeprecationNotice(modelId) !== null;
}

/**
 * Add a custom alias.
 */
export function addCustomAlias(from: string, to: string): void {
  customAliases()[from] = to;
}

/**
 * Remove a custom alias.
 */
export function removeCustomAlias(from: string): boolean {
  const custom = customAliases();
  if (custom[from]) {
    delete custom[from];
    return true;
  }
  return false;
}

/**
 * Get the built-in aliases (read-only reference).
 */
export function getBuiltInAliases(): Record<string, string> {
  return activeBuiltInAliases();
}

/** The built-in successor entries, whether or not they are switched on. */
export function getBuiltInSuccessorAliases(): Record<string, string> {
  return { ...BUILT_IN_SUCCESSORS };
}
