import {
  finalizePendingRequest,
  finalizePendingRequestById,
  updatePendingRequest,
  updatePendingRequestById,
  type PendingRequestIdentity,
  type PendingRequestMetadata,
  type PendingRequestOwner,
} from "./usageHistory";

export type PendingRequestScope = {
  id: string | null | undefined;
  owner?: PendingRequestOwner;
  model: string;
  provider: string;
  connectionId: string | null;
  /** The body carries upstream-only text (a forwarded reasoning draft): keep it out of previews. */
  upstreamOnly?: boolean;
};

const PENDING_PAYLOAD_KEYS = [
  "clientRequest",
  "providerRequest",
  "providerResponse",
  "clientResponse",
] as const;

/** The stand-in a retained preview shows for a body that is meant for the upstream only. */
export function upstreamOnlyPendingPayload(): unknown {
  return { _trouteai_omitted: "upstream-only" };
}

export function initialPendingBody(
  body: unknown,
  effectiveModel: string,
  upstreamOnly = false
): unknown {
  if (upstreamOnly) return upstreamOnlyPendingPayload();
  return body && typeof body === "object" && !Array.isArray(body)
    ? {
        ...(body as Record<string, unknown>),
        model:
          typeof (body as Record<string, unknown>).model === "string"
            ? (body as Record<string, unknown>).model
            : effectiveModel,
      }
    : body;
}

function protectPendingMetadata(
  scope: PendingRequestScope,
  metadata: PendingRequestMetadata
): PendingRequestMetadata {
  if (!scope.upstreamOnly) return metadata;
  // The request carries text for the upstream only, and a reply can quote it back.
  const protectedMetadata = { ...metadata };
  for (const key of PENDING_PAYLOAD_KEYS) {
    if (metadata[key] !== undefined) protectedMetadata[key] = upstreamOnlyPendingPayload();
  }
  return protectedMetadata;
}

/**
 * The exact attempt this scope owns: the captured owner first, then its ID. A scope with an
 * identity never falls back to the most-recent lookup, so a late completion cannot finalize
 * another request.
 */
function pendingScopeIdentity(scope: PendingRequestScope): PendingRequestIdentity | null {
  return scope.owner ?? (scope.id || null);
}

export function updatePendingScope(scope: PendingRequestScope, metadata: PendingRequestMetadata) {
  const retainedMetadata = protectPendingMetadata(scope, metadata);
  const identity = pendingScopeIdentity(scope);
  if (identity) {
    updatePendingRequestById(identity, retainedMetadata);
  } else {
    updatePendingRequest(scope.model, scope.provider, scope.connectionId, retainedMetadata);
  }
}

export function finalizePendingScope(scope: PendingRequestScope, metadata: PendingRequestMetadata) {
  const retainedMetadata = protectPendingMetadata(scope, metadata);
  const identity = pendingScopeIdentity(scope);
  if (identity) {
    finalizePendingRequestById(identity, retainedMetadata);
  } else {
    finalizePendingRequest(scope.model, scope.provider, scope.connectionId, retainedMetadata);
  }
}
