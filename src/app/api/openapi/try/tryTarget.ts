import { getModelSyncInternalBaseUrl } from "@/shared/services/modelSyncScheduler";

export const ALLOWED_TRY_PATH_PREFIXES = ["/api/", "/v1/", "/v1beta/"];

/**
 * The request goes to this server's own listener, never to an origin built from the
 * client's Host header (that would let a caller point the forwarded cookie at any host).
 */
export function buildTryTargetUrl(
  path: string,
  baseUrl: string = getModelSyncInternalBaseUrl()
): URL | null {
  const base = new URL(baseUrl);
  const basePath = base.pathname === "/" ? "" : base.pathname.replace(/\/$/, "");
  const target = new URL(`${basePath}${path}`, base.origin);
  if (target.origin !== base.origin || !target.pathname.startsWith(`${basePath}/`)) return null;
  // Dot segments are resolved by URL: the allowed prefixes are checked again on the result.
  const resolvedPath = target.pathname.slice(basePath.length);
  return ALLOWED_TRY_PATH_PREFIXES.some((prefix) => resolvedPath.startsWith(prefix))
    ? target
    : null;
}
