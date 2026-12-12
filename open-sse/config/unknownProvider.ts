import { PROVIDERS } from "./constants.ts";
import {
  getProviderById,
  isAnthropicCompatibleProvider,
  isOpenAICompatibleProvider,
} from "@/shared/constants/providers";

/**
 * Configuration for a provider id that has no entry in the provider registry. It carries no
 * address: such a provider is reached only through an address of its own account (a base URL,
 * a local default, a resource name), never through another provider's address with this
 * account's key.
 */
export const NO_ADDRESS_PROVIDER_CONFIG: Readonly<{ format: string }> = Object.freeze({
  format: "openai",
});

/** A custom OpenAI- or Anthropic-compatible node: it is made at run time and has its own base URL. */
export function isCompatibleNodeId(provider: unknown): boolean {
  return isOpenAICompatibleProvider(provider) || isAnthropicCompatibleProvider(provider);
}

/**
 * The configuration the default executor uses for `provider`: its registry entry; for a custom
 * node the OpenAI defaults as before (its requests take the node's own base URL); for any other
 * id the configuration without an address.
 */
export function executorConfigFor(provider: string) {
  const own = PROVIDERS[provider];
  if (own) return own;
  if (isCompatibleNodeId(provider)) return PROVIDERS.openai;
  return NO_ADDRESS_PROVIDER_CONFIG;
}

/**
 * Whether this release knows `provider`: an id of the provider registry, a custom node, or a
 * provider of the dashboard catalog. Executors registered by id are found before this is asked.
 */
export function isKnownProviderId(provider: unknown): boolean {
  if (typeof provider !== "string" || !provider) return false;
  return (
    Boolean(PROVIDERS[provider]) || isCompatibleNodeId(provider) || Boolean(getProviderById(provider))
  );
}

/** A request for a provider id this release does not know: nothing is sent anywhere. */
export class UnknownProviderError extends Error {
  readonly status = 400;
  readonly code = "unknown_provider";

  constructor(provider: string) {
    super(`Provider "${String(provider).slice(0, 100)}" is not known to this server; nothing was sent.`);
  }
}

export function assertKnownProvider(provider: string): void {
  if (!isKnownProviderId(provider)) throw new UnknownProviderError(provider);
}

/** The answer for a provider that has no address for this request (its account names none). */
export function providerWithoutAddressMessage(provider: string): string {
  return `Provider "${String(provider).slice(0, 100)}" has no address for this request; set the base URL of its account. Nothing was sent.`;
}

/** Whether `url` is an address a request can go to (absolute http or https). */
export function isDispatchableUrl(url: unknown): boolean {
  if (typeof url !== "string" || !url) return false;
  try {
    const { protocol } = new URL(url);
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}
