import { createErrorResponse } from "@/lib/api/errorResponse";
import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { validateDashboardCsrfToken } from "@/server/authz/csrf";
import { validateBrowserMutationOrigin } from "@/server/origin/publicOrigin";
import { isAuthRequired, isDashboardSessionAuthenticated } from "@/shared/utils/apiAuth";

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Management auth for a write under /api/v1/management/.
 *
 * The authz pipeline checks the origin of a write signed in by the dashboard cookie only for the
 * management class, and /api/v1/* is the client class. Without this check another page of the
 * same site (another app on localhost, a sibling subdomain), which the browser sends the cookie
 * with, could add proxies and route the gateway's traffic through them. The rule is the
 * pipeline's: the dashboard's own page, a tool that sends no Origin, or the dashboard CSRF token.
 * A request the browser marks as same-origin passes too: the dashboard sends no CSRF token to
 * /api/v1/*, and behind a reverse proxy its Origin is an address the gateway may not know.
 * API keys and the command token are not cookies and are not affected.
 */
export async function requireManagementWriteAuth(request: Request): Promise<Response | null> {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;

  if (READ_METHODS.has(request.method.toUpperCase())) return null;
  if (!(await isAuthRequired(request))) return null;
  if (!(await isDashboardSessionAuthenticated(request))) return null;

  if (request.headers.get("sec-fetch-site")?.toLowerCase() === "same-origin") return null;
  if (validateBrowserMutationOrigin(request).ok) return null;
  if (validateDashboardCsrfToken(request)) return null;

  return createErrorResponse({
    status: 403,
    message:
      "Invalid request origin. Dashboard writes must come from the dashboard page. Refresh the " +
      "dashboard and retry, or use an API key with the manage scope.",
    type: "invalid_request",
  });
}
