/**
 * The built-in Free combo: the free tiers of official provider APIs, tried in a fixed order with
 * the priority strategy, so a request moves to the next step when one tier is at its limit.
 *
 * Only providers the user connected are used. OVHcloud's connection needs no key (its anonymous
 * tier); like every provider it is used only once the owner added it, since a combo never sends
 * prompts to a provider the owner did not choose.
 * Every step is a row of the free catalog that holds (`freeModelCatalog.data.ts`: free access, no
 * card or ID gate, terms that allow this use, its page read for the current catalog); nothing that
 * shares a tool account or a web session is in it. tests/checks/check-free-combo.mts holds all of
 * this against the catalog and the provider registry.
 *
 * Pure data and one function: the combo builder page imports it, so it must not pull the provider
 * registry into the browser.
 */

/** How a step learns when its limit is over. */
export type FreeTierReset =
  /** The provider names the wait in its answer (retry-after or x-ratelimit-reset headers). */
  | "answer-headers"
  /** The provider resets at a fixed hour of a fixed time zone (`FREE_TIER_DAILY_RESET`). */
  | "daily-fixed";

export interface FreeComboStep {
  /** Provider id in the registry. */
  provider: string;
  /** The provider's alias: the prefix of the step's model name in a combo. */
  alias: string;
  modelId: string;
  /** True when the provider's connection needs no key (its free tier is anonymous). */
  keyless: boolean;
  reset: FreeTierReset;
  /** True when the provider may use the prompts of this free tier to improve its products. */
  trainsOnPrompts?: true;
}

export const FREE_COMBO_NAME = "free";

// Order: no sign-up first, then the largest daily token allowances, then the request-limited tiers.
// Groq: per-model 200K tokens a day, headers name the reset (console.groq.com/docs/rate-limits).
// SambaNova: 20 requests a day per model, x-ratelimit-reset-requests-day in the answer
// (docs.sambanova.ai/docs/en/models/rate-limits). Cloudflare: 10,000 neurons a day, "All limits
// reset daily at 00:00 UTC" (developers.cloudflare.com/workers-ai/platform/pricing/). Gemini: "Requests
// per day (RPD) quotas reset at midnight Pacific time" (ai.google.dev/gemini-api/docs/rate-limits); the
// free tier may use prompts to improve Google's products. OpenRouter: 50 free-model requests "per UTC
// day" without a $10 purchase (openrouter.ai/docs/api_reference/limits.md).
export const FREE_COMBO_STEPS: readonly FreeComboStep[] = [
  {
    provider: "ovhcloud",
    alias: "ovh",
    modelId: "gpt-oss-120b",
    keyless: true,
    reset: "answer-headers",
  },
  {
    provider: "groq",
    alias: "groq",
    modelId: "openai/gpt-oss-120b",
    keyless: false,
    reset: "answer-headers",
  },
  {
    provider: "groq",
    alias: "groq",
    modelId: "qwen/qwen3.8-27b",
    keyless: false,
    reset: "answer-headers",
  },
  {
    provider: "sambanova",
    alias: "samba",
    modelId: "gpt-oss-120b",
    keyless: false,
    reset: "answer-headers",
  },
  {
    provider: "cloudflare-ai",
    alias: "cf",
    modelId: "@cf/zai-org/glm-4.7-flash",
    keyless: false,
    reset: "daily-fixed",
  },
  {
    provider: "gemini",
    alias: "gemini",
    modelId: "gemini-3.8-flash",
    keyless: false,
    reset: "daily-fixed",
    trainsOnPrompts: true,
  },
  {
    provider: "openrouter",
    alias: "openrouter",
    modelId: "nvidia/nemotron-3-ultra-550b-a55b:free",
    keyless: false,
    reset: "daily-fixed",
  },
  {
    provider: "openrouter",
    alias: "openrouter",
    modelId: "google/gemma-4-31b-it:free",
    keyless: false,
    reset: "daily-fixed",
  },
];

/**
 * The fixed daily reset of the providers above that publish one. A combo step uses it when the
 * provider has no daily-reset clock of its own (`resolveComboDailyReset`), so a step at its daily
 * limit is skipped until that hour instead of until the host's midnight.
 */
export const FREE_TIER_DAILY_RESET: Readonly<Record<string, { timezone: string; hour: number }>> = {
  "cloudflare-ai": { timezone: "UTC", hour: 0 },
  gemini: { timezone: "America/Los_Angeles", hour: 0 },
  openrouter: { timezone: "UTC", hour: 0 },
};

/**
 * The Free combo's steps for the providers in `connected` (ids or aliases), in the fixed order.
 */
export function buildFreeComboModels(
  connected: Iterable<string>
): Array<{ model: string; weight: number }> {
  const have = new Set(connected);
  return FREE_COMBO_STEPS.filter((s) => have.has(s.provider) || have.has(s.alias)).map((s) => ({
    model: `${s.alias}/${s.modelId}`,
    weight: 0,
  }));
}

/** True when a combo step's model (`alias/model`) is a Free combo step whose prompts may train. */
export function freeComboStepTrainsOnPrompts(model: string): boolean {
  return FREE_COMBO_STEPS.some(
    (s) => s.trainsOnPrompts === true && `${s.alias}/${s.modelId}` === model
  );
}
