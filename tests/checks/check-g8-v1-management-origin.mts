// The proxy management API under /api/v1/management/ accepts the dashboard sign-in cookie, as
// the rest of the management API does, but the authz pipeline checks the origin of a cookie
// write only for /api/* outside /api/v1. A write that rides on the cookie must come from the
// dashboard's own page (or carry the dashboard CSRF token), as for /api/settings/*: otherwise
// another page of the same site (another app on localhost, another port) could add proxies and
// route the gateway's traffic through them with the owner's session. API keys are not cookies
// and stay as they are. In-process (the route handlers), no server, no network.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g8-v1-management-origin.mts
import { randomUUID } from "node:crypto";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

process.env.JWT_SECRET = "made-up-" + randomUUID();
process.env.API_KEY_SECRET ||= "made-up-" + "check-secret-" + randomUUID();
delete process.env.INITIAL_PASSWORD;
// The setup-complete write starts a loopback readiness probe on the dashboard port (20017 by
// default, the port of a real gateway): point it at a port that was free a moment ago instead.
{
  const net = await import("node:net");
  const probe = net.createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", () => done()));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((done) => probe.close(() => done()));
  process.env.DASHBOARD_PORT = String(port);
  delete process.env.TROUTEAI_PORT;
}

const proxies = await import("../../src/app/api/v1/management/proxies/route.ts");
const assignments = await import("../../src/app/api/v1/management/proxies/assignments/route.ts");
const bulkAssign = await import("../../src/app/api/v1/management/proxies/bulk-assign/route.ts");
const subs = await import("../../src/app/api/v1/management/proxy-subscriptions/route.ts");
const sub = await import("../../src/app/api/v1/management/proxy-subscriptions/[id]/route.ts");
const subRefresh = await import(
  "../../src/app/api/v1/management/proxy-subscriptions/[id]/refresh/route.ts"
);
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");
const { issueDashboardCsrfToken } = await import("../../src/server/authz/csrf.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const { hashManagementPassword } = await import("../../src/lib/auth/managementPassword.ts");
const { createApiKey } = await import("../../src/lib/db/apiKeys.ts");
const { listProxies } = await import("../../src/lib/localDb.ts");

await updateSettings({
  password: await hashManagementPassword("made-up-" + "g8-password"),
  setupComplete: true,
  requireLogin: true,
});
const session = await signDashboardSession();
const manageKey = (await createApiKey("g8 manage", "g8-machine", ["manage"])) as { key: string };

const own = "http://localhost:20340";
const other = "http://localhost:3000";
const proxyBody = () =>
  JSON.stringify({ name: "g8-" + randomUUID().slice(0, 8), type: "http", host: "198.51.100.9", port: 8080 });

type Opts = { origin?: string; site?: string; cookie?: boolean; key?: string; csrf?: string };
function req(path: string, method: string, opts: Opts, body?: string) {
  const h: Record<string, string> = { "content-type": "text/plain", host: "localhost:20340" };
  if (opts.origin) {
    h.origin = opts.origin;
    h["sec-fetch-site"] = opts.site ?? (opts.origin === own ? "same-origin" : "same-site");
  }
  if (opts.cookie) h.cookie = `auth_token=${session}`;
  if (opts.key) h.authorization = `Bearer ${opts.key}`;
  if (opts.csrf) h["x-trouteai-csrf"] = opts.csrf;
  return new Request(own + path, { method, headers: h, body });
}
const count = async () => (await listProxies({ includeSecrets: false, limit: 200, offset: 0 })).total;
const ctx = { params: Promise.resolve({ id: "g8-no-such-id" }) };
const foreign: Opts = { origin: other, cookie: true };

// Refused: every write handler, a cookie write from another page of the same site.
let before = await count();
let res = await proxies.POST(req("/api/v1/management/proxies", "POST", foreign, proxyBody()));
check("POST proxies from another page with the cookie is refused", res.status === 403, `status ${res.status}`);
check("and no proxy is added", (await count()) === before, `${before} -> ${await count()}`);
res = await proxies.PATCH(req("/api/v1/management/proxies", "PATCH", foreign, "{}"));
check("PATCH proxies from another page is refused", res.status === 403, `status ${res.status}`);
res = await proxies.DELETE(req("/api/v1/management/proxies?id=g8", "DELETE", foreign));
check("DELETE proxies from another page is refused", res.status === 403, `status ${res.status}`);
res = await assignments.PUT(
  req("/api/v1/management/proxies/assignments", "PUT", foreign, JSON.stringify({ scope: "global" }))
);
check("PUT assignments from another page is refused", res.status === 403, `status ${res.status}`);
res = await bulkAssign.PUT(req("/api/v1/management/proxies/bulk-assign", "PUT", foreign, "{}"));
check("PUT bulk-assign from another page is refused", res.status === 403, `status ${res.status}`);
res = await subs.POST(req("/api/v1/management/proxy-subscriptions", "POST", foreign, "{}"));
check("POST subscriptions from another page is refused", res.status === 403, `status ${res.status}`);
res = await sub.PATCH(req("/api/v1/management/proxy-subscriptions/g8", "PATCH", foreign, "{}"), ctx);
check("PATCH a subscription from another page is refused", res.status === 403, `status ${res.status}`);
res = await sub.DELETE(req("/api/v1/management/proxy-subscriptions/g8", "DELETE", foreign), ctx);
check("DELETE a subscription from another page is refused", res.status === 403, `status ${res.status}`);
res = await subRefresh.POST(req("/api/v1/management/proxy-subscriptions/g8/refresh", "POST", foreign), ctx);
check("refresh a subscription from another page is refused", res.status === 403, `status ${res.status}`);

// Still allowed.
before = await count();
res = await proxies.POST(req("/api/v1/management/proxies", "POST", { origin: own, cookie: true }, proxyBody()));
check("the dashboard's own page still adds a proxy", res.status === 201 && (await count()) === before + 1, `status ${res.status}`);
res = await proxies.POST(req("/api/v1/management/proxies", "POST", { cookie: true }, proxyBody()));
check("a signed-in tool that sends no Origin still adds a proxy", res.status === 201, `status ${res.status}`);
const csrf = issueDashboardCsrfToken(req("/", "GET", { cookie: true }))?.token;
res = await proxies.POST(req("/api/v1/management/proxies", "POST", { ...foreign, csrf }, proxyBody()));
check("a signed-in write with the dashboard CSRF token still passes", res.status === 201, `status ${res.status}`);
// The dashboard behind a reverse proxy: the browser sees the public address, the gateway does not
// know it, and the dashboard sends no CSRF token to /api/v1/*. The browser marks the request of
// its own page as same-origin, which no page script can fake.
res = await proxies.POST(
  req("/api/v1/management/proxies", "POST", { origin: "https://gw.example.test", site: "same-origin", cookie: true }, proxyBody())
);
check("the dashboard behind a reverse proxy still adds a proxy", res.status === 201, `status ${res.status}`);
res = await proxies.POST(req("/api/v1/management/proxies", "POST", { origin: other, key: manageKey.key }, proxyBody()));
check("a manage key from another page still adds a proxy (keys are not cookies)", res.status === 201, `status ${res.status}`);
res = await proxies.GET(req("/api/v1/management/proxies", "GET", foreign));
check("a read from another page is not changed by this rule", res.status === 200, `status ${res.status}`);
res = await proxies.POST(req("/api/v1/management/proxies", "POST", { origin: other }, proxyBody()));
check("no cookie and no key is still refused", res.status === 401, `status ${res.status}`);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
