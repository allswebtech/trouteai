import { getApiKeyMetadata } from "@/lib/localDb";
import { extractApiKey } from "@/sse/services/auth";
import { isDashboardSessionAuthenticated } from "@/shared/utils/apiAuth";

export interface ApiKeyRequestScope {
  apiKey: string | null;
  apiKeyId: string | null;
  apiKeyMetadata: Awaited<ReturnType<typeof getApiKeyMetadata>>;
  rejection: Response | null;
  isSessionAuth: boolean;
}

/**
 * The accounts a key may use ("Allowed accounts"), for an account lookup on a route outside the
 * chat path: null when the key names none, so every account stays usable.
 */
export function keyAllowedConnections(
  apiKeyInfo: { allowedConnections?: unknown } | null | undefined
): string[] | null {
  const listed = Array.isArray(apiKeyInfo?.allowedConnections)
    ? apiKeyInfo.allowedConnections.filter(
        (id): id is string => typeof id === "string" && id.length > 0
      )
    : [];
  return listed.length > 0 ? listed : null;
}

export async function getApiKeyRequestScope(request: Request): Promise<ApiKeyRequestScope> {
  const isSessionAuth = await isDashboardSessionAuthenticated(request);
  const apiKey = extractApiKey(request);
  if (!apiKey) {
    return { apiKey: null, apiKeyId: null, apiKeyMetadata: null, rejection: null, isSessionAuth };
  }

  const apiKeyMetadata = await getApiKeyMetadata(apiKey);
  return {
    apiKey,
    apiKeyId: apiKeyMetadata?.id || null,
    apiKeyMetadata,
    rejection: null,
    isSessionAuth,
  };
}
