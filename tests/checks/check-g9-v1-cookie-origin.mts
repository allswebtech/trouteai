// Cookie writes to /api/v1. The dashboard sign-in cookie is accepted on /api/v1 (the client
// class), and the browser sends it along from any page of the same site (another app on
// localhost, another port). The pipeline checked the origin of a cookie write only for the
// management class, so another page could spend quota through chat requests, upload or delete
// files and batches with the owner's session. A cookie write must come from the dashboard's own
// page; requests with an API key (what coding tools send) must not change at all.
// In-process: the peer stamp and the real authz pipeline. No server.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g9-v1-cookie-origin.mts
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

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
delete process.env.TROUTEAI_TRUST_PROXY;

const { runAuthzPipeline } = await import("../../src/server/authz/pipeline.ts");
const { stampPeerIp, ensurePeerStampToken } = await import("../../scripts/dev/peer-stamp.mjs");
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const { hashManagementPassword } = await import("../../src/lib/auth/managementPassword.ts");
const { createApiKey } = await import("../../src/lib/db/apiKeys.ts");
ensurePeerStampToken();

await updateSettings({
  password: await hashManagementPassword("made-up-" + "g9-password"),
  setupComplete: true,
  requireLogin: true,
});
const session = await signDashboardSession();
const apiKey = ((await createApiKey("g9 key", "g9-machine")) as { key: string }).key;

const HOST = "localhost:20340";
const OWN = `http://${HOST}`;
const OTHER = "http://localhost:3000";

type Opts = { origin?: string; site?: string; cookie?: boolean; key?: string };
/** A request through the peer stamp and the pipeline; 200 when it reaches the route. */
async function status(path: string, method: string, o: Opts) {
  const headers: Record<string, string> = { host: HOST, "content-type": "application/json" };
  if (o.origin) {
    headers.origin = o.origin;
    headers["sec-fetch-site"] = o.site ?? (o.origin === OWN ? "same-origin" : "same-site");
  }
  if (o.cookie) headers.cookie = `auth_token=${session}`;
  if (o.key) headers.authorization = `Bearer ${o.key}`;
  const nodeReq = { headers, socket: { remoteAddress: "127.0.0.1" } };
  stampPeerIp(nodeReq);
  const req = new NextRequest(OWN + path, {
    method,
    headers: nodeReq.headers as Record<string, string>,
    body: method === "GET" ? undefined : "{}",
  });
  const res = await runAuthzPipeline(req, { enforce: true });
  return res.headers.get("x-middleware-next") ? 200 : res.status;
}

const writes: Array<[string, string]> = [
  ["/api/v1/chat/completions", "POST"],
  ["/api/v1/messages", "POST"],
  ["/api/v1/files", "POST"],
  ["/api/v1/files/file-1", "DELETE"],
  ["/api/v1/batches", "POST"],
  ["/api/v1/management/proxies", "POST"],
];
for (const [p, m] of writes) {
  const s = await status(p, m, { origin: OTHER, cookie: true });
  check(`cookie ${m} ${p} from another page of the site is refused`, s === 403, `status ${s}`);
}
let s = await status("/api/v1/chat/completions", "POST", { origin: "https://evil.example", site: "cross-site", cookie: true });
check("cookie write from another site is refused", s === 403, `status ${s}`);

for (const [p, m] of writes) {
  const s1 = await status(p, m, { origin: OWN, cookie: true });
  check(`cookie ${m} ${p} from the dashboard page passes`, s1 === 200, `status ${s1}`);
}
s = await status("/api/v1/chat/completions", "POST", { origin: "https://gw.example", site: "same-origin", cookie: true });
check("cookie write the browser marks same-origin (behind a proxy) passes", s === 200, `status ${s}`);
s = await status("/api/v1/chat/completions", "POST", { cookie: true });
check("cookie write with no Origin (a script) passes, as on the management API", s === 200, `status ${s}`);
s = await status("/api/v1/models", "GET", { origin: OTHER, cookie: true });
check("a cookie read from another page is not changed", s === 200, `status ${s}`);

for (const [p, m] of writes.slice(0, 2)) {
  const a = await status(p, m, { key: apiKey });
  check(`API key ${m} ${p} without Origin passes`, a === 200, `status ${a}`);
  const b = await status(p, m, { key: apiKey, origin: OTHER });
  check(`API key ${m} ${p} with a foreign Origin passes as before`, b === 200, `status ${b}`);
}
process.exit(failed ? 1 : 0);
