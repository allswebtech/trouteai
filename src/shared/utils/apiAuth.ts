/**
 * API Authentication Guard — Shared utility for protecting API routes.
 *
 * Management APIs require a dashboard session, while client-facing APIs may still
 * accept Bearer API keys. Route scope is inferred from the request pathname.
 *
 * @module shared/utils/apiAuth
 */

import { isDashboardSessionTokenValid } from "@/server/auth/dashboardSession";
import { getCachedSettings } from "@/lib/db/readCache";
import {
  AUTHZ_HEADER_PEER_LOCALITY,
  PEER_IP_HEADER,
  VIA_PROXY_HEADER,
} from "@/server/authz/headers";
import { classifyStampedPeerLocality } from "@/server/authz/peerStamp";
import { classifyHostLocality } from "@/server/authz/routeGuard";
import { isPublicApiRoute } from "@/shared/constants/publicApiRoutes";
import { DASHBOARD_SESSION_COOKIE } from "@/shared/utils/dashboardSessionToken";
import { extractApiKey } from "@/sse/services/auth";
import { isLocalRequest } from "../../../scripts/dev/request-locality.mjs";
import { hasConfiguredOidc, hasConfiguredPassword } from "./credentialSurface";

type RequestLike = {
  cookies?: {
    get?: (name: string) => { value?: string } | undefined;
  };
  headers?: Headers;
  method?: string;
  nextUrl?: { hostname?: string | null; pathname?: string | null } | null;
  url?: string;
  /** Real socket peer, present only for direct Node / test callers (never in the proxy runtime). */
  ip?: string;
  socket?: { remoteAddress?: string };
};

export interface AuthRequiredOptions {
  /**
   * Pre-resolved trusted peer verdict. The authz policy layer already resolves
   * locality from the token-stamped real TCP peer (`peerContext.isLoopbackRequest`)
   * and hands it down, so the first-run gate never re-derives it from headers on
   * the ORIGINAL (pre-strip) request — where a client-supplied copy of the
   * pipeline's own locality header could still be present.
   */
  loopback?: boolean;
  /**
   * Judge a public-classified path as if it were a management path. A public route
   * that does its own management check (`requireManagementAuth`) must not inherit the
   * "public, no auth needed" shortcut of the fresh-install window, or a remote caller
   * passes the check before a password exists.
   */
  ignorePublicRoute?: boolean;
}

export { hasConfiguredOidc, hasConfiguredPassword };

function getRequestPathname(request: RequestLike | Request | null | undefined): string | null {
  const nextPathname =
    request &&
    typeof request === "object" &&
    "nextUrl" in request &&
    request.nextUrl &&
    typeof request.nextUrl.pathname === "string"
      ? request.nextUrl.pathname
      : null;

  if (nextPathname) return nextPathname;

  const rawUrl =
    request && typeof request === "object" && "url" in request && typeof request.url === "string"
      ? request.url
      : "";

  if (!rawUrl) return null;

  try {
    return new URL(rawUrl, "http://localhost").pathname;
  } catch {
    return null;
  }
}

function isOnboardingBootstrapPath(pathname: string | null): boolean {
  return pathname === "/dashboard/onboarding";
}

function isRequireLoginBootstrapWritePath(pathname: string | null, method: string): boolean {
  return pathname === "/api/settings/require-login" && method.toUpperCase() === "POST";
}

function getRequestMethod(request: RequestLike | Request | null | undefined): string {
  if (
    request &&
    typeof request === "object" &&
    "method" in request &&
    typeof request.method === "string"
  ) {
    return request.method.toUpperCase();
  }
  return "GET";
}

function getHeaderValue(
  request: RequestLike | Request | null | undefined,
  name: string
): string | null {
  const requestHeaders =
    request && typeof request === "object" && "headers" in request ? request.headers : undefined;
  return requestHeaders?.get?.(name) ?? null;
}

function getSocketPeerAddress(request: RequestLike | Request | null | undefined): string | null {
  if (!request || typeof request !== "object") return null;
  const candidate = request as RequestLike;
  if (typeof candidate.ip === "string" && candidate.ip) return candidate.ip;
  const remoteAddress = candidate.socket?.remoteAddress;
  return typeof remoteAddress === "string" && remoteAddress ? remoteAddress : null;
}

/**
 * True only when the request provably comes from the machine itself (the one rule of
 * scripts/dev/request-locality.mjs: a loopback socket AND a loopback Host AND no forwarding
 * header). Never derived from the Host header alone, which any client can spoof.
 */
export function isTrustedLoopbackRequest(
  request: RequestLike | Request | null | undefined
): boolean {
  return getRequestPeerLocality(request) === "loopback";
}

/** The same verdict as isTrustedLoopbackRequest (the name route handlers use). */
export function isLoopbackRequest(request: RequestLike | Request | null | undefined): boolean {
  return isTrustedLoopbackRequest(request);
}

/**
 * Trusted three-way locality of the caller, so route handlers can apply the LOCAL_ONLY
 * semantics (loopback OR private LAN, never via a reverse proxy) to a single capability
 * inside a route that stays reachable remotely. Signals, in this order:
 *
 *   1. The token-stamped real TCP peer (`PEER_IP_HEADER` + `VIA_PROXY_HEADER`, written by
 *      the custom Node server after deleting any client-supplied value; the via-proxy
 *      marker also carries the Host and forwarding verdict). This is what the policy layer
 *      sees on the ORIGINAL request. A stamp that fails validation → remote.
 *   2. The pipeline's own locality verdict (`AUTHZ_HEADER_PEER_LOCALITY`), which route
 *      handlers see after `runAuthzPipeline` stripped every client-supplied copy and
 *      re-stamped it from (1). Trusted only while the per-process stamp token exists.
 *   3. A real socket peer for direct Node callers that never went through the pipeline:
 *      loopback only with a loopback Host and no forwarding header.
 *
 * Anything else → remote (fail closed).
 */
export function getRequestPeerLocality(
  request: RequestLike | Request | null | undefined
): "loopback" | "lan" | "remote" {
  if (!request || typeof request !== "object") return "remote";

  const stampToken = process.env.TROUTEAI_PEER_STAMP_TOKEN;

  const stampedPeer = getHeaderValue(request, PEER_IP_HEADER);
  if (stampedPeer !== null) {
    return classifyStampedPeerLocality(
      stampedPeer,
      getHeaderValue(request, VIA_PROXY_HEADER),
      stampToken
    );
  }

  const pipelineVerdict = getHeaderValue(request, AUTHZ_HEADER_PEER_LOCALITY);
  if (pipelineVerdict !== null && stampToken) {
    return pipelineVerdict === "loopback" || pipelineVerdict === "lan" ? pipelineVerdict : "remote";
  }

  const socketPeer = getSocketPeerAddress(request);
  if (!socketPeer) return "remote";
  const locality = classifyHostLocality(socketPeer);
  if (locality !== "loopback") return locality;
  return isLocalRequest({
    socketAddress: socketPeer,
    get: (name: string) => getHeaderValue(request, name),
  })
    ? "loopback"
    : "remote";
}

function getCookieValueFromHeader(headers: Headers | undefined, name: string): string | null {
  const cookieHeader = headers?.get("cookie") || headers?.get("Cookie");
  if (!cookieHeader) return null;

  for (const segment of cookieHeader.split(";")) {
    const [rawKey, ...rawValue] = segment.split("=");
    if (!rawKey || rawValue.length === 0) continue;
    if (rawKey.trim() !== name) continue;
    return rawValue.join("=").trim();
  }

  return null;
}

function getRequestApiKey(
  request: RequestLike | Request | null | undefined,
  opts?: { allowUrl?: boolean }
): string | null {
  if (!request || typeof request !== "object") return null;

  const headers = "headers" in request ? request.headers : undefined;
  const rawUrl = "url" in request && typeof request.url === "string" ? request.url : null;
  const pathname = getRequestPathname(request);
  const syntheticUrl = rawUrl || (pathname ? `http://localhost${pathname}` : null);

  // Management auth never honours a URL-borne credential (defence-in-depth: the
  // path-scoped token is a client-API affordance only — a credential in the URL
  // must not authenticate a management route).
  const allowUrl = opts?.allowUrl !== false;

  return extractApiKey({ headers, url: allowUrl ? syntheticUrl : null }, { allowUrl });
}

async function validateBearerApiKey(apiKey: string | null): Promise<boolean> {
  if (!apiKey) return false;

  try {
    const { validateApiKey } = await import("@/lib/db/apiKeys");
    return await validateApiKey(apiKey);
  } catch {
    return false;
  }
}

/**
 * Check whether a Bearer API key is valid AND carries a scope that authorizes
 * it on management API routes (`/api/*` excluding `/api/v1/*` and the public
 * allowlist). Returns `false` for unscoped keys so that the existing
 * default-deny posture on management routes is preserved.
 *
 * Scope set is sourced from `@/shared/constants/managementScopes` so this
 * helper stays in lockstep with `requireManagementAuth.hasManageScope`.
 */
async function validateBearerApiKeyForManagement(apiKey: string | null): Promise<boolean> {
  if (!apiKey) return false;

  try {
    const [{ validateApiKey, getApiKeyMetadata }, { hasManageScope }] = await Promise.all([
      import("@/lib/db/apiKeys"),
      import("@/shared/constants/managementScopes"),
    ]);
    const valid = await validateApiKey(apiKey);
    if (!valid) return false;

    const metadata = await getApiKeyMetadata(apiKey);
    if (!metadata) return false;

    return hasManageScope(metadata.scopes);
  } catch {
    return false;
  }
}

/**
 * Whether the bearer key on this request holds `scope`, or a full management
 * scope. Used by the cache routes so a machine client with `read:cache` or
 * `write:cache` can reach them without a dashboard session. A key
 * with only one of those scopes does not pass `isAuthenticated`, which is
 * what keeps it out of every other management route.
 */
export async function isCacheScopedKey(request: Request, scope: string): Promise<boolean> {
  const apiKey = extractApiKey(request, { allowUrl: false });
  if (!apiKey) return false;
  try {
    const [{ validateApiKey, getApiKeyMetadata }, { hasCacheScope }] = await Promise.all([
      import("@/lib/db/apiKeys"),
      import("@/shared/constants/managementScopes"),
    ]);
    if (!(await validateApiKey(apiKey))) return false;
    const metadata = await getApiKeyMetadata(apiKey);
    if (!metadata) return false;
    return hasCacheScope(metadata.scopes, scope);
  } catch {
    return false;
  }
}

export function isManagementApiRequest(request: RequestLike | Request): boolean {
  const pathname = getRequestPathname(request);
  if (!pathname?.startsWith("/api/")) return false;
  if (pathname.startsWith("/api/v1/")) return false;
  return !isPublicApiRoute(pathname, getRequestMethod(request));
}

export async function isDashboardSessionAuthenticated(
  request?: RequestLike | Request | null
): Promise<boolean> {
  if (!process.env.JWT_SECRET) return false;

  let token =
    request &&
    typeof request === "object" &&
    "cookies" in request &&
    request.cookies?.get?.(DASHBOARD_SESSION_COOKIE)?.value
      ? request.cookies.get(DASHBOARD_SESSION_COOKIE)?.value || null
      : null;

  const requestHeaders =
    request && typeof request === "object" && "headers" in request ? request.headers : undefined;

  if (!token) {
    token = getCookieValueFromHeader(requestHeaders, DASHBOARD_SESSION_COOKIE);
  }

  if (!token) {
    try {
      // Lazy: `next/headers` only resolves inside the Next.js runtime. The MCP server
      // bundle now reaches this module through keyConnectionScope → comboTargetKeyPolicy
      // → apiKeyPolicy and must stay importable on plain Node.
      const { cookies } = await import("next/headers");
      const cookieStore = await cookies();
      token = cookieStore.get(DASHBOARD_SESSION_COOKIE)?.value || null;
    } catch {
      token = null;
    }
  }

  if (!token) return false;

  return isDashboardSessionTokenValid(token);
}

// ──────────────── Auth Verification ────────────────

/**
 * Check if a request is authenticated.
 *
 * @returns null if authenticated, error message string if not
 */
export async function verifyAuth(request: any): Promise<string | null> {
  if (await isDashboardSessionAuthenticated(request)) {
    return null;
  }

  const isManagement = isManagementApiRequest(request);
  const apiKey = getRequestApiKey(request, { allowUrl: !isManagement });
  if (isManagement) {
    if (await validateBearerApiKeyForManagement(apiKey)) {
      return null;
    }
    return apiKey ? "Invalid management token" : "Authentication required";
  }

  if (await validateBearerApiKey(apiKey)) {
    return null;
  }

  return "Authentication required";
}

/**
 * Check if a request is authenticated — boolean convenience wrapper for route handlers.
 *
 * Uses `cookies()` from next/headers (App Router compatible) and Bearer API key.
 * Returns true if authenticated, false otherwise.
 *
 * Unlike `verifyAuth`, this does NOT check `isAuthRequired()` — callers that
 * need to conditionally skip auth should check that separately.
 */
export async function isAuthenticated(request: Request): Promise<boolean> {
  // If settings say login/auth is disabled, treat all requests as authenticated
  if (!(await isAuthRequired(request))) {
    return true;
  }

  if (await isDashboardSessionAuthenticated(request)) {
    return true;
  }

  const isManagement = isManagementApiRequest(request);
  const apiKey = getRequestApiKey(request, { allowUrl: !isManagement });
  if (isManagement) {
    return validateBearerApiKeyForManagement(apiKey);
  }

  return validateBearerApiKey(apiKey);
}

/**
 * Check if a route is in the public (no-auth) allowlist.
 */
export function isPublicRoute(pathname: string, method = "GET"): boolean {
  return isPublicApiRoute(pathname, method);
}

/**
 * Check if authentication is required based on settings.
 * If requireLogin is explicitly false, auth is skipped. Fresh installs without
 * a password keep their unauthenticated bootstrap path only on loopback
 * requests; exposed network requests must configure INITIAL_PASSWORD or log in.
 *
 * "Loopback" is the trusted peer verdict (`isLoopbackRequest` above, or the
 * policy-supplied `options.loopback`), never the Host header.
 */
export async function isAuthRequired(
  request?: RequestLike | Request | null | undefined,
  options?: AuthRequiredOptions
): Promise<boolean> {
  try {
    // Cached read (5s TTL): updateSettings() busts it synchronously, so
    // requireLogin flips take effect on the very next request. Writers that
    // bypass updateSettings() (the CLI settings-store.mjs in another process)
    // can lag by up to the 5s TTL.
    const settings = await getCachedSettings();
    if (settings.requireLogin === false) return false;

    if (
      !hasConfiguredPassword(settings) &&
      !hasConfiguredOidc(settings) &&
      !process.env.INITIAL_PASSWORD
    ) {
      // First run (no admin password yet): only the machine itself may use the dashboard
      // without signing in. A remote visitor must never be able to claim the instance;
      // remote setups sign in with INITIAL_PASSWORD (generated on first boot if unset).
      if (!request) return true;

      const pathname = getRequestPathname(request);
      const method = getRequestMethod(request);
      if (!options?.ignorePublicRoute && pathname && isPublicApiRoute(pathname, method)) {
        return false;
      }

      if (!(options?.loopback ?? isTrustedLoopbackRequest(request))) return true;

      if (
        isOnboardingBootstrapPath(pathname) ||
        isRequireLoginBootstrapWritePath(pathname, method)
      ) {
        return false;
      }

      return settings.setupComplete === true;
    }

    return true;
  } catch (error: any) {
    // On error, require auth (secure by default)
    // Log the error so failures (e.g., SQLITE_BUSY) aren't silent 401s
    console.error(
      "[API_AUTH_GUARD] isAuthRequired failed, defaulting to true:",
      error?.message || error
    );
    return true;
  }
}
