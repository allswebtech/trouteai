import { NextResponse } from "next/server";
import { buildErrorBody } from "@trouteai/open-sse/utils/error.ts";
import { getAuditRequestContext, logAuditEvent } from "@/lib/compliance/index";
import { cookies } from "next/headers";
import { revokeDashboardSession, SESSION_COOKIE_NAME } from "@/server/auth/dashboardSession";

export const logoutRouteInternals = {
  getCookieStore: cookies,
  revokeDashboardSession,
};

const LOGOUT_RETRY_AFTER_SECONDS = 1;

export async function POST(request) {
  const auditContext = getAuditRequestContext(request);
  const cookieStore = await logoutRouteInternals.getCookieStore();

  // Clearing the cookie only ends the session in this browser. A copy of the token would stay
  // valid for the rest of its 30 days, so the session is also revoked on the server, and the
  // sign-out only succeeds once that revocation is saved. A cookie that is not a valid token is
  // cleared and nothing is revoked.
  try {
    await logoutRouteInternals.revokeDashboardSession(cookieStore.get(SESSION_COOKIE_NAME)?.value);
  } catch (error) {
    // Fail closed: keep the cookie and report a retryable error instead of a sign-out that
    // would leave copies of the token valid.
    console.error(
      "[auth] Failed to revoke the signed-out session:",
      error instanceof Error ? error.name : typeof error
    );
    logAuditEvent({
      action: "auth.logout.failed",
      actor: "admin",
      target: "dashboard-auth",
      resourceType: "auth_session",
      status: "failed",
      ipAddress: auditContext.ipAddress || undefined,
      requestId: auditContext.requestId,
      metadata: { reason: "revocation_not_persisted" },
    });
    return NextResponse.json(
      buildErrorBody(503, "Sign-out could not be completed. Please try again."),
      {
        status: 503,
        headers: {
          "Cache-Control": "no-store",
          "Retry-After": String(LOGOUT_RETRY_AFTER_SECONDS),
        },
      }
    );
  }

  cookieStore.delete(SESSION_COOKIE_NAME);
  logAuditEvent({
    action: "auth.logout.success",
    actor: "admin",
    target: "dashboard-auth",
    resourceType: "auth_session",
    status: "success",
    ipAddress: auditContext.ipAddress || undefined,
    requestId: auditContext.requestId,
  });
  return NextResponse.json({ success: true });
}
