// The request translator's tool side channels on a translated body: Responses namespace
// identities (`{ namespace, name }` values) and provider name aliases (string values).

export type NamespaceIdentity = { namespace: string; name: string };

/**
 * Take both side channels off the translated body: the namespace identities and the provider
 * name aliases. Every producer today (openai-to-gemini, claude-to-gemini, openai-to-claude)
 * publishes only a string-valued `_toolNameMap`; the identity extractor below takes that map as
 * the identity map, so the aliases are read first, or the answer's sanitized tool names never
 * come back to the client. Nothing is left on the body that is about to be sent.
 */
export function extractRequestToolMetadata(translatedBody: Record<string, unknown>): {
  requestToolIdentityMap: Map<string, NamespaceIdentity> | null;
  toolNameAliasMap: Map<string, string> | null;
} {
  const toolNameAliasMap = toToolNameAliasMap(
    translatedBody._toolNameMap instanceof Map ? translatedBody._toolNameMap : null
  );
  const requestToolIdentityMap = extractRequestToolIdentityMap(translatedBody);
  delete translatedBody._toolNameMap;
  return {
    requestToolIdentityMap,
    toolNameAliasMap: toolNameAliasMap ?? toToolNameAliasMap(requestToolIdentityMap),
  };
}

/** A string-valued copy when every value of `map` is a string alias, otherwise null. */
export function toToolNameAliasMap(
  map: ReadonlyMap<string, unknown> | null | undefined
): Map<string, string> | null {
  if (!(map instanceof Map) || map.size === 0) return null;
  const aliases = new Map<string, string>();
  for (const [wireName, originalName] of map) {
    if (typeof originalName !== "string") return null;
    aliases.set(wireName, originalName);
  }
  return aliases;
}

/**
 * The alias map the response translator gets. A map a later step wrote on the body (the Kiro
 * name truncation) wins, then the Claude passthrough's own map, then a string-only map recovered
 * from the identity channel. Object-valued namespace identities are never used as aliases.
 */
export function resolveResponseToolNameMap(
  translatedToolNameMap: unknown,
  nativeClaudeToolNameMap: Map<string, string> | null,
  requestToolIdentityMap: ReadonlyMap<string, unknown> | null
): Map<string, string> | null {
  if (translatedToolNameMap instanceof Map && translatedToolNameMap.size > 0) {
    return translatedToolNameMap as Map<string, string>;
  }
  return nativeClaudeToolNameMap ?? toToolNameAliasMap(requestToolIdentityMap);
}

/**
 * Take the request's namespace identity map off the translated body.
 *
 * The dedicated `_namespaceToolIdentityMap` wins: on a hub-and-spoke pivot the second step
 * (openai-to-claude, openai-to-gemini) publishes its own string alias map on `_toolNameMap`, so
 * that key alone can hold aliases instead of identities. `_toolNameMap` stays the fallback for the
 * producers that use only it. When both are there and `_toolNameMap` holds aliases, it is left on
 * the body for the response name map; in every other case both keys are removed.
 */
export function extractRequestToolIdentityMap(
  translatedBody: Record<string, unknown>
): Map<string, NamespaceIdentity> | null {
  const namespaceIdentityMap = translatedBody._namespaceToolIdentityMap;
  const legacyMap = translatedBody._toolNameMap;
  const hasNamespaceMap = namespaceIdentityMap instanceof Map;
  const requestToolIdentityMap = hasNamespaceMap
    ? namespaceIdentityMap
    : legacyMap instanceof Map
      ? legacyMap
      : null;
  delete translatedBody._namespaceToolIdentityMap;
  if (!hasNamespaceMap || !toToolNameAliasMap(legacyMap as Map<string, unknown> | null)) {
    delete translatedBody._toolNameMap;
  }
  return requestToolIdentityMap as Map<string, NamespaceIdentity> | null;
}
