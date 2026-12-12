import { NextResponse } from "next/server";
import { getRouteHandlerTranslations } from "@/i18n/routeHandlerTranslations";
import { isTrustedLoopbackRequest } from "@/shared/utils/apiAuth";
import {
  CSP_HEADER,
  buildContentSecurityPolicy,
  createCspNonce,
  readCspNonce,
} from "@/server/security/csp.mjs";
import { handleTraeCallback } from "./handleCallback";

/**
 * GET /authorize
 *
 * Loopback callback for the Trae SOLO desktop OAuth flow (auth_from=solo).
 * Trae's authorize server validates that auth_callback_url ends with the
 * literal `/authorize` path — any other path makes the page short-circuit
 * to "Login Failed". So this handler lives at the app root, not under
 * /api/oauth/trae/. The provider tag is implicit (only Trae uses /authorize).
 *
 * Receives the redirect from https://www.trae.ai/authorization after the user
 * confirms login. Trae's auth server packs the entire credential set into
 * query parameters (no separate token-exchange HTTP call exists):
 *
 *   userJwt   — JSON string with { ClientID, Token, RefreshToken, TokenExpireAt,
 *               RefreshExpireAt, TokenExpireDuration }
 *   userInfo  — JSON string with { UserID, TenantID, Region, AIRegion, ... }
 *   refreshToken, loginTraceID, host, refreshExpireAt, userRegion, scope — flat fields
 *
 * We parse the bundle, persist a connection via `createProviderConnection`
 * (which encrypts the token), and return an HTML page that postMessages the
 * opening window before closing itself — that's how TraeAuthModal knows
 * the import succeeded.
 *
 * State validation: the dashboard requests a one-time state from
 * POST /api/oauth/trae/authorize-state and passes it as `login_trace_id` in the
 * authorize URL; Trae echoes it back as `loginTraceID`. The callback is only
 * honoured for a state issued that way, and the modal checks the echoed value
 * before trusting the postMessage.
 */
function htmlClose(
  request: Request,
  message: Record<string, unknown>,
  t: (key: string) => string
): NextResponse {
  // Embedding values: only emit the small/sanitized status payload — never the
  // raw token. We post to the loopback origin pair (localhost + 127.0.0.1) on
  // this same port rather than "*": Trae forces the callback onto 127.0.0.1,
  // but the dashboard opener is usually on localhost, so a single
  // window.location.origin target would silently drop the message. Restricting
  // to the two known loopback hosts keeps it secure (CWE-359) and working.
  const safe = JSON.stringify({
    type: "trae-oauth-callback",
    ...message,
  }).replace(/</g, "\\u003c");
  const title = message.success ? t("traeAuthorizationSuccess") : t("traeAuthorizationFailed");
  const body = message.success ? t("closeAuthorizationWindow") : t("returnToDashboard");
  // CSP without 'unsafe-inline': the inline script runs only with the nonce. src/proxy.ts
  // already sent a nonce CSP for this path (that response header wins), so reuse its nonce;
  // otherwise make one and send the matching policy ourselves.
  const nonce = readCspNonce(request.headers) ?? createCspNonce();
  const policy = buildContentSecurityPolicy({
    nonce,
    isDev: process.env.NODE_ENV === "development",
  });
  return new NextResponse(
    `<!doctype html><html><body style="font:16px sans-serif;padding:40px">
      <h2 style="margin:0 0 8px">${title}</h2>
      <p>${body}</p>
      <script nonce="${nonce}">
        (function () {
          try {
            if (!window.opener) return;
            var msg = ${safe};
            var loc = window.location;
            var targets = [loc.origin];
            var alt = loc.hostname === "127.0.0.1" ? "localhost" : loc.hostname === "localhost" ? "127.0.0.1" : null;
            if (alt) targets.push(loc.protocol + "//" + alt + (loc.port ? ":" + loc.port : ""));
            targets.forEach(function (t) { try { window.opener.postMessage(msg, t); } catch (e) {} });
          } catch (e) {}
        })();
        setTimeout(function () { window.close(); }, ${message.success ? 800 : 4000});
      </script>
    </body></html>`,
    { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", [CSP_HEADER]: policy } }
  );
}

export async function GET(request: Request) {
  // Not next-intl/server: a route handler that reaches src/i18n/request.ts bundles every
  // locale catalog a second time. See src/i18n/routeHandlerTranslations.ts.
  const t = await getRouteHandlerTranslations("auth");
  // This page runs before any sign-in and stores a connection, so only this computer may use
  // it. Trae always sends the browser back to http://127.0.0.1:<port>/authorize, so the real
  // popup is a loopback peer; a caller from the network or through a tunnel is not.
  if (!isTrustedLoopbackRequest(request)) {
    return htmlClose(
      request,
      {
        success: false,
        error: "Trae sign-in can only finish on the computer that runs the gateway",
      },
      t
    );
  }
  const q = new URL(request.url).searchParams;
  try {
    const result = await handleTraeCallback(q);
    return htmlClose(request, result, t);
  } catch (err: any) {
    console.error("[trae callback] error:", err);
    return htmlClose(
      request,
      {
        success: false,
        error: "Internal error during callback",
        loginTraceId: q.get("loginTraceID") ?? undefined,
      },
      t
    );
  }
}
