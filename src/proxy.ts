import { NextResponse, type NextRequest } from "next/server";
import { runAuthzPipeline } from "./server/authz/pipeline";
import { headlessGateResponse } from "./lib/system/headless";
import { quotaPanelGateResponse } from "./server/selfService/panelRoute";
import { isAuthzPipelinePath, isDashboardPagePath } from "./server/security/proxyRoutes";
import {
  CSP_HEADER,
  CSP_NONCE_HEADER,
  buildContentSecurityPolicy,
  createCspNonce,
} from "./server/security/csp.mjs";

// The proxy runs in its own runtime and never runs the warm-ups of instrumentation-node.ts, so
// its first request would load the database driver on the request path. Warm the settings
// cache once at boot instead; a failure is logged and never rejects the module.
void import("./lib/db/readCache")
  .then(({ getCachedSettings }) => getCachedSettings())
  .catch((err: unknown) => {
    console.error(
      "[proxy] DB settings warm failed; requests will use default limits:",
      err instanceof Error ? err.message : err
    );
  });

function nonceCsp(): { policy: string; forward: Record<string, string> } {
  const nonce = createCspNonce();
  const policy = buildContentSecurityPolicy({
    nonce,
    isDev: process.env.NODE_ENV === "development",
  });
  // Next.js reads the nonce from the request CSP header and adds it to its own scripts;
  // src/app/layout.tsx and HTML route handlers read it from CSP_NONCE_HEADER. Both are
  // always overwritten here, so a client cannot choose the nonce.
  return { policy, forward: { [CSP_HEADER]: policy, [CSP_NONCE_HEADER]: nonce } };
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Headless mode (TROUTEAI_HEADLESS=1): dashboard pages answer 404 JSON before the pipeline
  // runs; every other route is untouched (src/lib/system/headless.ts).
  const headlessResponse = headlessGateResponse(pathname);
  if (headlessResponse) return headlessResponse;
  // Self-service quota page: while QUOTA_SELF_PANEL is off or the provider is unknown,
  // /quota/<provider> is answered with a 404 here, before rendering starts, so the status is
  // a real 404 (the root loading.tsx would otherwise stream a 200 first).
  const panelGate = quotaPanelGateResponse(request);
  if (panelGate) return panelGate;

  if (isAuthzPipelinePath(pathname)) {
    if (!isDashboardPagePath(pathname)) {
      // API / client routes, "/" and the quota embed (it sets its own frame-ancestors CSP):
      // the static CSP from next.config.mjs.
      return runAuthzPipeline(request, { enforce: true });
    }
    const { policy, forward } = nonceCsp();
    const response = await runAuthzPipeline(request, {
      enforce: true,
      forwardRequestHeaders: forward,
    });
    // Only when the page is actually rendered; login redirects and JSON rejections keep
    // the static header.
    if (response.headers.has("x-middleware-next")) {
      response.headers.set(CSP_HEADER, policy);
    }
    return response;
  }

  // Every other page (login, onboarding, callback, error pages, /authorize, ...):
  // no authz pipeline (same as before), only the per-request nonce CSP.
  const { policy, forward } = nonceCsp();
  const requestHeaders = new Headers(request.headers);
  for (const [name, value] of Object.entries(forward)) requestHeaders.set(name, value);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set(CSP_HEADER, policy);
  return response;
}

// Next compiles this matcher from the regexp source only and drops the case-insensitive flag,
// while the rewrites in next.config.mjs keep it: a literal "/v1/:path*" never matches "/V1/..."
// although the rewrite still routes it to the handler. The client aliases are therefore spelled
// with case groups ("([vV]1)"), which need no flag. Keep these in sync with
// src/server/security/proxyRoutes.ts, the rewrites in next.config.mjs and
// src/server/authz/classify.ts.
export const config = {
  matcher: [
    // The authz pipeline runs for exactly these paths (isAuthzPipelinePath mirrors them).
    "/",
    "/dashboard/:path*",
    "/home",
    "/home/:path*",
    "/api/:path*",
    "/:v1seg([vV]1)/:path*",
    "/:v1seg([vV]1)",
    "/:v1betaseg([vV]1[bB][eE][tT][aA])/:path*",
    "/:v1betaseg([vV]1[bB][eE][tT][aA])",
    "/:chatseg([cC][hH][aA][tT])/:path*",
    "/:respseg([rR][eE][sS][pP][oO][nN][sS][eE][sS])/:path*",
    "/:respseg([rR][eE][sS][pP][oO][nN][sS][eE][sS])",
    "/:codexseg([cC][oO][dD][eE][xX])/:path*",
    "/:codexseg([cC][oO][dD][eE][xX])",
    "/:modelsseg([mM][oO][dD][eE][lL][sS])",
    // Public, ticket-gated connect pages and the public self-service quota page: classified
    // PUBLIC, but the pipeline still strips client-sent trusted headers and stamps locality.
    "/:connectseg([cC][oO][nN][nN][eE][cC][tT])/:path*",
    "/:connectseg([cC][oO][nN][nN][eE][cC][tT])",
    "/:quotaseg([qQ][uU][oO][tT][aA])/:path*",
    "/:quotaseg([qQ][uU][oO][tT][aA])",
    // Quota-tracker embed (/embed/quota): framed by allowlisted origins, so it needs the
    // pipeline's session classification, Host check and local/remote stamp.
    "/embed/:path*",
    // All other pages, for the per-request CSP nonce. Skipped (they keep the static CSP
    // header and never ran the proxy): Next.js internals (/_next/*), the JSON API aliases
    // rewritten in next.config.mjs (/anthropic, /openai, /metrics, /debug), the health
    // check, and files with an extension (public/ assets, sw.js, manifest.webmanifest).
    "/((?!_next/|(?:anthropic|openai|metrics|debug|healthz)(?:/|$)|.*\\.[A-Za-z0-9]+$).*)",
  ],
};
