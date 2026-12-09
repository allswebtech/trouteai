type RequestToolIdentity = { namespace: string; name: string };

function asRequestToolIdentity(value: unknown): RequestToolIdentity | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { namespace, name } = value as Record<string, unknown>;
  return typeof namespace === "string" && namespace && typeof name === "string" && name
    ? { namespace, name }
    : null;
}

/**
 * Resolve a flattened Chat function name back to the identity declared by the request's
 * Responses namespace tool. The request path supplies this map on the response translation
 * state.
 *
 * Some models' tool parsers write the registered `namespace__leaf` wire name as
 * `namespace.leaf`. That spelling is accepted only when it matches an identity already in the
 * request's map; a namespace is never guessed by splitting an unknown name.
 */
export function resolveRequestToolIdentity(identityMap: unknown, toolName: string) {
  if (!toolName || !identityMap) return null;

  const direct =
    identityMap instanceof Map
      ? identityMap.get(toolName)
      : typeof identityMap === "object" && !Array.isArray(identityMap)
        ? (identityMap as Record<string, unknown>)[toolName]
        : undefined;
  const directIdentity = asRequestToolIdentity(direct);
  if (directIdentity) return directIdentity;

  // Only a dotted name can be the other spelling; skip the scan for every other miss.
  if (!toolName.includes(".")) return null;
  const candidates =
    identityMap instanceof Map
      ? identityMap.values()
      : typeof identityMap === "object" && !Array.isArray(identityMap)
        ? Object.values(identityMap as Record<string, unknown>)
        : [];
  for (const candidate of candidates) {
    const identity = asRequestToolIdentity(candidate);
    if (identity && `${identity.namespace}.${identity.name}` === toolName) return identity;
  }
  return null;
}
