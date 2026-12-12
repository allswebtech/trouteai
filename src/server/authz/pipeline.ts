import { anthropicErrorTypeForStatus } from "@/shared/utils/anthropicErrorShape";
import {
  SESSION_MAX_AGE_SECONDS,
  SESSION_REVOKED_ERROR_CODE,
  signDashboardSession,
  verifyDashboardSession,
} from "../auth/dashboardSession";
import { NextResponse, type NextRequest } from "next/server";
import { getCachedBodySizeSettings } from "../../lib/db/readCache";
import { isDraining } from "../../lib/gracefulShutdown";
import { checkBodySize, getBodySizeLimit } from "../../shared/middleware/bodySizeGuard";
import { resolveIncomingCorrelationId } from "../../shared/utils/correlationPreserve";
import { DASHBOARD_SESSION_COOKIE } from "@/shared/utils/dashboardSessionToken";
import { generateRequestId } from "../../shared/utils/requestId";
import { applyCorsHeaders } from "../cors/origins";
import {
  shouldUseSecureCookie,
  trustsForwardedHeaders,
  validateBrowserMutationOrigin,
} from "../origin/publicOrigin";
import { classifyRoute } from "./classify";
import { WORK_TICKET_HEADER, beginClientWork } from "./clientWork";
import { validateDashboardCsrfToken } from "./csrf";
import {
  classifyStampedPeerLocality,
  resolveStampedPeer,
  resolveTrustedClientIp,
} from "./peerStamp";
import { isLoopbackRequest, isPrivateLanRequest } from "./peerContext";
import { checkRequestIP } from "@trouteai/open-sse/services/ipFilter.ts";
import { clientApiPolicy } from "./policies/clientApi";
import { getPresentedApiKeyStatus } from "@/lib/db/apiKeys";
import { extractApiKeyCandidates } from "@/sse/services/clientApiKeyResolver";
import { managementPolicy } from "./policies/management";
import { publicPolicy } from "./policies/public";
import {
  AUTHZ_HEADER_AUTH_ID,
  AUTHZ_HEADER_AUTH_KIND,
  AUTHZ_HEADER_AUTH_LABEL,
  AUTHZ_HEADER_AUTH_SCOPES,
  AUTHZ_HEADER_CLIENT_IP,
  AUTHZ_HEADER_DASHBOARD_LOCAL_ACCESS,
  AUTHZ_HEADER_PEER_LOCALITY,
  AUTHZ_HEADER_REQUEST_ID,
  AUTHZ_HEADER_ROUTE_CLASS,
  AUTHZ_HEADER_TRUSTED_PEER_IP,
  AUTHZ_TRUSTED_HEADERS,
  CLI_TOKEN_HEADER,
  PEER_IP_HEADER,
  VIA_PROXY_HEADER,
  AUTHZ_HEADER_TRUSTED_CLIENT_IP,
} from "./headers";
import { isLocalOnlyPath } from "./routeGuard";
import type { AuthSubject, RouteClass, RouteClassification } from "./types";
import type { AuthOutcome, AuthRejection, RoutePolicy } from "./context";

export interface AuthzPipelineOptions {
  enforce?: boolean;
  /**
   * Extra headers to forward to the route (e.g. the per-request CSP nonce for pages).
   * Set after the client-supplied trusted headers are stripped; they never change the
   * auth decision.
   */
  forwardRequestHeaders?: Readonly<Record<string, string>>;
}

const POLICIES: Record<RouteClass, RoutePolicy> = {
  PUBLIC: publicPolicy,
  CLIENT_API: clientApiPolicy,
  MANAGEMENT: managementPolicy,
};

let staleDashboardJwtWarningEmitted = false;

function isStaleDashboardJwtError(error: unknown): boolean {
  const code =
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : "";

  if (
    code === "ERR_JWS_SIGNATURE_VERIFICATION_FAILED" ||
    code === "ERR_JWT_EXPIRED" ||
    code === "ERR_JWS_INVALID" ||
    code === "ERR_JWT_CLAIM_VALIDATION_FAILED" ||
    code === SESSION_REVOKED_ERROR_CODE
  ) {
    return true;
  }

  return error instanceof Error && error.message.includes("signature verification failed");
}

function stampSubject(headers: Headers, subject: AuthSubject): void {
  headers.set(AUTHZ_HEADER_AUTH_KIND, subject.kind);
  headers.set(AUTHZ_HEADER_AUTH_ID, subject.id);
  if (subject.label) headers.set(AUTHZ_HEADER_AUTH_LABEL, subject.label);
  if (subject.scopes && subject.scopes.length > 0) {
    headers.set(AUTHZ_HEADER_AUTH_SCOPES, subject.scopes.join(","));
  }
}

function isRejection(outcome: AuthOutcome): outcome is AuthRejection {
  return outcome.allow === false;
}

function rejectionResponse(
  outcome: AuthRejection,
  classification: RouteClassification,
  requestId: string
): NextResponse {
  // The Anthropic-format routes answer in the Messages API's error shape
  // ({type: "error", error: {type, message}}); the other fields stay.
  const anthropicRoute = /\/v1\/messages(\/|$)/.test(classification.normalizedPath);
  const response = NextResponse.json(
    {
      ...(anthropicRoute ? { type: "error" } : {}),
      error: {
        ...(anthropicRoute ? { type: anthropicErrorTypeForStatus(outcome.status) } : {}),
        code: outcome.code,
        message: outcome.message,
        correlation_id: requestId,
      },
    },
    { status: outcome.status }
  );
  response.headers.set(AUTHZ_HEADER_REQUEST_ID, requestId);
  response.headers.set(AUTHZ_HEADER_ROUTE_CLASS, classification.routeClass);
  // A refused or missing key for the gateway does not mend itself: tell the client not to try
  // again (Claude Code otherwise retried the gateway's own 401 for minutes).
  if (outcome.status === 401 || outcome.status === 403) {
    response.headers.set("x-should-retry", "false");
  }
  return response;
}

function isDashboardPath(pathname: string): boolean {
  return (
    pathname === "/dashboard" ||
    pathname.startsWith("/dashboard/") ||
    pathname === "/home" ||
    pathname.startsWith("/home/")
  );
}

function isManagementDashboardRoute(
  classification: RouteClassification,
  pathname: string
): boolean {
  return classification.routeClass === "MANAGEMENT" && isDashboardPath(pathname);
}

function getCookieValue(request: NextRequest, name: string): string | null {
  const fromCookies = request.cookies.get(name)?.value;
  if (fromCookies) return fromCookies;

  const cookieHeader = request.headers.get("cookie") || request.headers.get("Cookie");
  if (!cookieHeader) return null;

  for (const segment of cookieHeader.split(";")) {
    const [rawKey, ...rawValue] = segment.split("=");
    if (!rawKey || rawValue.length === 0) continue;
    if (rawKey.trim() === name) return rawValue.join("=").trim() || null;
  }

  return null;
}

async function refreshDashboardSessionIfNeeded(
  response: NextResponse,
  request: NextRequest
): Promise<void> {
  if (!process.env.JWT_SECRET?.trim()) return;

  const token = getCookieValue(request, DASHBOARD_SESSION_COOKIE);
  if (!token) return;

  try {
    const payload = await verifyDashboardSession(token);
    const exp = typeof payload.exp === "number" ? payload.exp : null;
    if (!exp) return;

    const now = Math.floor(Date.now() / 1000);
    const refreshWindowSeconds = 7 * 24 * 60 * 60;
    if (exp - now >= refreshWindowSeconds) return;

    // Carry the passkey binding over: deleting the passkey must still end a refreshed session.
    const freshToken = await signDashboardSession({ passkeyId: payload.passkeyId });

    response.cookies.set(DASHBOARD_SESSION_COOKIE, freshToken, {
      httpOnly: true,
      secure: shouldUseSecureCookie(request),
      sameSite: "lax",
      path: "/",
      maxAge: SESSION_MAX_AGE_SECONDS,
    });
  } catch (error) {
    if (isStaleDashboardJwtError(error)) {
      response.cookies.delete(DASHBOARD_SESSION_COOKIE);
      if (!staleDashboardJwtWarningEmitted) {
        staleDashboardJwtWarningEmitted = true;
        console.warn("[Authz] Dropped stale dashboard session cookie during auto-refresh");
      }
      return;
    }

    console.error("[Authz] JWT auto-refresh failed:", error);
  }
}

function dashboardLoginRedirect(request: NextRequest, requestId: string): NextResponse {
  const response = NextResponse.redirect(new URL(`${request.nextUrl.basePath}/login`, request.url));
  response.cookies.delete(DASHBOARD_SESSION_COOKIE);
  stampRouteResponse(response, requestId, "MANAGEMENT");
  applyCorsHeaders(response, request);
  return response;
}

function drainingResponse(requestId: string): NextResponse {
  const response = NextResponse.json(
    {
      error: {
        code: "SERVICE_UNAVAILABLE",
        message: "Server is shutting down",
        correlation_id: requestId,
      },
    },
    { status: 503 }
  );
  response.headers.set(AUTHZ_HEADER_REQUEST_ID, requestId);
  response.headers.set("Retry-After", "5");
  return response;
}

function invalidOriginResponse(requestId: string): NextResponse {
  const response = NextResponse.json(
    {
      error: {
        code: "INVALID_ORIGIN",
        message:
          "Invalid request origin. Same-origin dashboard writes must include a valid dashboard CSRF token. " +
          "Refresh the dashboard and retry, or set TROUTEAI_PUBLIC_BASE_URL for non-dashboard browser integrations.",
        correlation_id: requestId,
      },
    },
    { status: 403 }
  );
  response.headers.set(AUTHZ_HEADER_REQUEST_ID, requestId);
  return response;
}

function isUnsafeMutationMethod(method: string): boolean {
  return !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());
}

function stampRouteResponse(
  response: Response,
  requestId: string,
  routeClass: RouteClass
): Response {
  response.headers.set(AUTHZ_HEADER_REQUEST_ID, requestId);
  response.headers.set(AUTHZ_HEADER_ROUTE_CLASS, routeClass);
  return response;
}

async function getBodySizeSettings(): Promise<Record<string, unknown> | undefined> {
  try {
    return await getCachedBodySizeSettings();
  } catch (error) {
    console.warn(
      "[Authz] Failed to load request body limit settings:",
      error instanceof Error ? error.message : error
    );
    return undefined;
  }
}

export async function runAuthzPipeline(
  request: NextRequest,
  options: AuthzPipelineOptions = {}
): Promise<Response> {
  const { pathname } = request.nextUrl;
  const method = request.method;

  const requestId = generateRequestId();

  if (pathname === "/") {
    // Zed's native-app sign-in redirects the browser to the loopback ROOT
    // (http://127.0.0.1:<port>/?user_id=...&access_token=...), ignoring any
    // path. When the dashboard's own loopback port is reused as native_app_port
    // (see src/lib/oauth/providers/zed-hosted.ts), that redirect lands HERE. The
    // root page (src/app/page.tsx) is meant to forward the payload to the
    // /callback relay, but this middleware runs first and the redirect below
    // only built `basePath + "/dashboard"` — dropping the query string and
    // silently losing the zed-hosted / native_app_signin result. Detect the
    // native callback and forward it straight to /callback preserving the
    // params, mirroring page.tsx.
    const { searchParams, search } = request.nextUrl;
    const hasNativeCallback = searchParams.get("user_id") && searchParams.get("access_token");
    const response = NextResponse.redirect(
      new URL(
        hasNativeCallback
          ? `${request.nextUrl.basePath}/callback${search}`
          : `${request.nextUrl.basePath}/dashboard`,
        request.url
      )
    );
    return stampRouteResponse(response, requestId, "MANAGEMENT");
  }

  const classification = classifyRoute(pathname, method);
  const guardedPathname = classification.normalizedPath;
  const managementDashboardRoute = isManagementDashboardRoute(classification, pathname);

  // Relax the CORS origin fallback ONLY for the token-authenticated API
  // surface (CLIENT_API: /v1/*, /v1beta/*, codex/responses aliases) and
  // read-only PUBLIC endpoints. These authenticate via Authorization /
  // x-api-key headers that browsers never auto-attach, so echoing the caller's
  // Origin (or `*`) there carries no credentialed-session / CSRF risk — it just
  // lets browser/Electron clients read responses they are already
  // entitled to. MANAGEMENT (cookie-authed dashboard) and non-read-only PUBLIC
  // routes (e.g. /api/cloud/, which sets Allow-Credentials in its own handler)
  // stay exactly fail-closed.
  const corsRelaxOrigin =
    classification.routeClass === "CLIENT_API" ||
    (classification.routeClass === "PUBLIC" && classification.reason === "public_readonly_prefix");

  if (guardedPathname.startsWith("/api/") && isDraining()) {
    const response = drainingResponse(requestId);
    stampRouteResponse(response, requestId, classification.routeClass);
    applyCorsHeaders(response, request, corsRelaxOrigin);
    return response;
  }

  if (guardedPathname.startsWith("/api/") && method !== "GET" && method !== "OPTIONS") {
    const bodySizeSettings = await getBodySizeSettings();
    const bodySizeRejection = checkBodySize(
      request,
      getBodySizeLimit(guardedPathname, bodySizeSettings)
    );
    if (bodySizeRejection) {
      stampRouteResponse(bodySizeRejection, requestId, classification.routeClass);
      applyCorsHeaders(bodySizeRejection, request, corsRelaxOrigin);
      return bodySizeRejection;
    }
  }

  const requestHeaders = new Headers(request.headers);
  for (const trusted of AUTHZ_TRUSTED_HEADERS) {
    requestHeaders.delete(trusted);
  }
  // The trusted peer-IP + via-proxy stamps are read by the policy from the
  // ORIGINAL request (above); strip them from the forwarded headers so the
  // per-process token never reaches route handlers or upstream providers.
  requestHeaders.delete(PEER_IP_HEADER);
  requestHeaders.delete(VIA_PROXY_HEADER);
  requestHeaders.delete(WORK_TICKET_HEADER);
  for (const [name, value] of Object.entries(options.forwardRequestHeaders ?? {})) {
    requestHeaders.set(name, value);
  }

  requestHeaders.set(AUTHZ_HEADER_ROUTE_CLASS, classification.routeClass);
  // Client API handlers can use the supplied X-Request-Id as an idempotency key.
  const clientRequestId =
    classification.routeClass === "CLIENT_API"
      ? resolveIncomingCorrelationId(requestHeaders.get(AUTHZ_HEADER_REQUEST_ID))
      : null;
  requestHeaders.set(AUTHZ_HEADER_REQUEST_ID, clientRequestId ?? requestId);
  // Stamp a trusted, non-secret locality verdict derived from the real stamped
  // peer IP AND the via-proxy marker. Route handlers (e.g. cliTokenAuth) read
  // this instead of re-deriving locality from the spoofable Host header. The
  // client-supplied values (if any) were already removed by the
  // AUTHZ_TRUSTED_HEADERS strip above. When the via-proxy marker is set, a
  // loopback socket is the proxy hop, not the end-user — verdict is downgraded
  // to "remote" so the LOCAL_ONLY gate is not bypassed by a request arriving
  // through an external reverse proxy (nginx / Caddy / Cloudflare Tunnel).
  // See peerStamp.ts and the upstream reference for the full rationale.
  const peerLocality = classifyStampedPeerLocality(
    request.headers.get(PEER_IP_HEADER),
    request.headers.get(VIA_PROXY_HEADER),
    process.env.TROUTEAI_PEER_STAMP_TOKEN
  );
  requestHeaders.set(AUTHZ_HEADER_PEER_LOCALITY, peerLocality);
  // Stamp the resolved, non-spoofable peer IP for route handlers that need
  // the real client IP (e.g. login rate-limit key). Only set when the stamp
  // token is configured and the HMAC signature validates; absent otherwise.
  const trustedPeerIp = resolveStampedPeer(
    request.headers.get(PEER_IP_HEADER),
    process.env.TROUTEAI_PEER_STAMP_TOKEN
  );
  if (trustedPeerIp) {
    requestHeaders.set(AUTHZ_HEADER_TRUSTED_PEER_IP, trustedPeerIp);
  }
  // Local CLI-token auth is decided centrally above. Preserve that trusted
  // decision for route-level requireManagementAuth without forwarding the
  // machine token itself: custom client auth headers are stripped before the
  // route runs, so the route consumes only the stamped auth subject.
  requestHeaders.delete(CLI_TOKEN_HEADER);

  // Trusted client IP for per-IP controls that must not be spoofable (login
  // brute-force guard, operator IP allow/block filter, audit logs). Derived
  // from the token-stamped real TCP peer + via-proxy marker: the real socket
  // IP on a direct connection, the forwarded end-user IP behind a trusted
  // local proxy. Route handlers read AUTHZ_HEADER_CLIENT_IP instead of the
  // client-controlled X-Forwarded-For / X-Real-IP / CF-Connecting-IP. null
  // (no stamped peer) leaves the header unset so header-based fallbacks still
  // work on socket-less paths.
  // The forwarding headers name the client only when TROUTEAI_TRUST_PROXY trusts the peer that
  // sent them (the IP list's rule below). Otherwise any caller writes them itself and would get
  // a fresh login-guard bucket and a made-up audit address per request.
  // The IP list still reads the named address first, where it can only refuse more (below).
  const forwarding = {
    cfConnectingIp: request.headers.get("cf-connecting-ip"),
    xForwardedFor: request.headers.get("x-forwarded-for"),
    xRealIp: request.headers.get("x-real-ip"),
  };
  const namedClientIp = resolveTrustedClientIp(
    request.headers.get(PEER_IP_HEADER),
    request.headers.get(VIA_PROXY_HEADER),
    forwarding,
    process.env.TROUTEAI_PEER_STAMP_TOKEN
  );
  const trustedClientIp = trustsForwardedHeaders(request)
    ? namedClientIp
    : resolveTrustedClientIp(
        request.headers.get(PEER_IP_HEADER),
        request.headers.get(VIA_PROXY_HEADER),
        {},
        process.env.TROUTEAI_PEER_STAMP_TOKEN
      );
  if (trustedClientIp) {
    requestHeaders.set(AUTHZ_HEADER_CLIENT_IP, trustedClientIp);
    // The same address under the name route handlers that key a per-client control on "who
    // is calling" (the relay throttle, the device tracker) read.
    requestHeaders.set(AUTHZ_HEADER_TRUSTED_CLIENT_IP, trustedClientIp);
  }

  if (method === "OPTIONS") {
    const preflight = new NextResponse(null, { status: 204 });
    preflight.headers.set(AUTHZ_HEADER_REQUEST_ID, requestId);
    preflight.headers.set(AUTHZ_HEADER_ROUTE_CLASS, classification.routeClass);
    applyCorsHeaders(preflight, request, corsRelaxOrigin);
    return preflight;
  }

  if (!options.enforce) {
    // Server-owned credentials are refused even when client auth is advisory.
    if (classification.routeClass === "CLIENT_API") {
      for (const credential of extractApiKeyCandidates(request)) {
        if ((await getPresentedApiKeyStatus(credential)) !== "system") continue;
        const response = rejectionResponse(
          { allow: false, status: 401, code: "AUTH_002", message: "Invalid API key" },
          classification,
          requestId
        );
        applyCorsHeaders(response, request, corsRelaxOrigin);
        return response;
      }
    }

    const response = NextResponse.next({ request: { headers: requestHeaders } });
    response.headers.set(AUTHZ_HEADER_REQUEST_ID, requestId);
    response.headers.set(AUTHZ_HEADER_ROUTE_CLASS, classification.routeClass);
    applyCorsHeaders(response, request, corsRelaxOrigin);
    return response;
  }

  // IP filter: enforce the operator's IP blacklist/whitelist on the
  // external surface. Loopback is exempt so the local operator can never lock
  // themselves out of the dashboard (they can always fix the list from
  // localhost). checkIP is a no-op when the filter is disabled.
  if (peerLocality !== "loopback") {
    let ipVerdict = checkRequestIP(request, namedClientIp);
    // A forwarding header names the client only when TROUTEAI_TRUST_PROXY trusts the peer that
    // sent it. Otherwise any caller may have written it itself, so the real TCP peer must pass
    // the list too: a forged X-Forwarded-For can then make the answer stricter, never looser.
    const stampedPeer = resolveStampedPeer(
      request.headers.get(PEER_IP_HEADER),
      process.env.TROUTEAI_PEER_STAMP_TOKEN
    );
    if (ipVerdict.allowed && stampedPeer && !trustsForwardedHeaders(request)) {
      ipVerdict = checkRequestIP(request, stampedPeer.replace(/^::ffff:/i, ""));
    }
    if (!ipVerdict.allowed) {
      const blocked = NextResponse.json(
        { error: ipVerdict.reason || "Access denied" },
        { status: 403 }
      );
      stampRouteResponse(blocked, requestId, classification.routeClass);
      applyCorsHeaders(blocked, request, corsRelaxOrigin);
      return blocked;
    }
  }

  const policy = POLICIES[classification.routeClass];
  const context = { request, classification, requestId };
  const outcome = await policy.evaluate(context);

  if (isRejection(outcome)) {
    if (managementDashboardRoute) {
      return dashboardLoginRedirect(request, requestId);
    }

    const rejection = rejectionResponse(outcome, classification, requestId);
    // Rejections keep the presence-based relax: their bodies are fixed error
    // envelopes (no data), and browser clients with a revoked or mistyped key
    // must still be able to read the 401 instead of an opaque CORS failure.
    applyCorsHeaders(rejection, request, corsRelaxOrigin);
    return rejection;
  }

  // A write signed in by the dashboard cookie must come from the dashboard's own page, on the
  // management API and on /api/v1 alike: the browser sends the cookie along from any other page
  // of the same site too. On /api/v1 the dashboard sends no CSRF token, so a request the browser
  // marks as same-origin passes there (as in managementWriteAuth.ts). API keys are not cookies.
  // Anonymous management callers (requireLogin=false) run the browser-origin check too:
  // nothing else stops a web page the operator visits from driving the management API (a
  // cross-site page posting to the loopback port, or a DNS-rebinding page whose Host and
  // Origin both carry the attacker's domain). Callers that send no Origin (CLI, curl) are
  // unaffected. Only a session can prove same-origin with a CSRF token.
  const cookieWriteClass =
    classification.routeClass === "MANAGEMENT" || classification.routeClass === "CLIENT_API";
  const sessionWrite = cookieWriteClass && outcome.subject.kind === "dashboard_session";
  const anonymousManagementWrite =
    classification.routeClass === "MANAGEMENT" && outcome.subject.kind === "anonymous";
  if ((sessionWrite || anonymousManagementWrite) && isUnsafeMutationMethod(method)) {
    const originVerdict = validateBrowserMutationOrigin(request);
    const csrfOriginFallback =
      sessionWrite &&
      originVerdict.reason === "invalid-origin" &&
      validateDashboardCsrfToken(request);
    const sameOriginClientWrite =
      sessionWrite &&
      classification.routeClass === "CLIENT_API" &&
      request.headers.get("sec-fetch-site")?.toLowerCase() === "same-origin";
    if (!originVerdict.ok && !csrfOriginFallback && !sameOriginClientWrite) {
      const rejection = invalidOriginResponse(requestId);
      rejection.headers.set(AUTHZ_HEADER_ROUTE_CLASS, classification.routeClass);
      applyCorsHeaders(rejection, request);
      return rejection;
    }
  }

  // LOCAL_ONLY handlers under the dashboard prefix never render the layout. Keep the
  // layout verdict out of those requests.
  if (isDashboardPath(guardedPathname) && !isLocalOnlyPath(guardedPathname, method)) {
    // Match the LOCAL_ONLY policy while the original request's trusted stamps are available.
    const isLocal = isLoopbackRequest(context) || isPrivateLanRequest(context);
    requestHeaders.set(AUTHZ_HEADER_DASHBOARD_LOCAL_ACCESS, isLocal ? "local" : "remote");
  }
  stampSubject(requestHeaders, outcome.subject);
  // A client's request that passed the sign-in is work an updater must not cut (clientWork.ts).
  if (classification.routeClass === "CLIENT_API") {
    beginClientWork(request.headers.get(WORK_TICKET_HEADER), outcome.subject);
  }

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set(AUTHZ_HEADER_REQUEST_ID, requestId);
  response.headers.set(AUTHZ_HEADER_ROUTE_CLASS, classification.routeClass);
  // Only relax CORS for a CLIENT_API request whose credential actually
  // validated. requestCarriesTokenOrPreflight() looks at header presence, and on
  // a keyless install (REQUIRE_API_KEY=false) clientApiPolicy serves an
  // unvalidated credential as anonymous; an anonymous response keeps the
  // fail-closed origin policy.
  const relaxForValidatedCredential =
    corsRelaxOrigin &&
    (classification.routeClass !== "CLIENT_API" || outcome.subject.kind !== "anonymous");
  applyCorsHeaders(response, request, relaxForValidatedCredential);
  if (corsRelaxOrigin && !relaxForValidatedCredential) {
    // The anonymous response still negotiates content-encoding: keep the
    // `Vary: Accept-Encoding` that applyCorsHeaders() stamps on this surface.
    response.headers.append("Vary", "Accept-Encoding");
  }
  if (managementDashboardRoute) {
    await refreshDashboardSessionIfNeeded(response, request);
  }
  return response;
}
