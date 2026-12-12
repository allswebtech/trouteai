/** One card entry for an OpenAI/Anthropic/Claude Code compatible provider. */
export function toCompatibleProviderEntry<P extends { id: string }, S>(
  provider: P,
  getStats: (providerId: string, authType: "apikey") => S
) {
  return {
    providerId: provider.id,
    provider,
    stats: getStats(provider.id, "apikey"),
    displayAuthType: "compatible" as const,
    toggleAuthType: "apikey" as const,
  };
}
