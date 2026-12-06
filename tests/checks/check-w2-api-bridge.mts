// The separate API port (API_PORT other than PORT, src/lib/apiBridgeServer.ts) passes calls on to
// the dashboard over loopback with a loopback Host. The dashboard must still judge each call by
// the API port's real caller: a tunnel on this computer passes the visitor's Host on, and that
// visitor is not this computer (no skip of the IP list, no LOCAL_ONLY route, no command token).
// In-process: the real bridge, and a stand-in dashboard that stamps and judges each call the way
// scripts/dev/run-next.mjs and the authz pipeline do. Ports come from the system.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-api-bridge.mts
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";

process.on("warning", () => {});
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { ensurePeerStampToken } = await import("../../scripts/dev/peer-stamp.mjs");
const { stampPeerIpKeepingBridgeStamp } = await import("../../scripts/dev/ws-peer-forward.mjs");
const { classifyStampedPeerLocality } = await import("../../src/server/authz/peerStamp.ts");
ensurePeerStampToken();

const one = (v: string | string[] | undefined) => (typeof v === "string" ? v : null);

// The stand-in dashboard: the stamp of run-next.mjs, then the pipeline's locality verdict.
const dashboard = http.createServer((req, res) => {
  stampPeerIpKeepingBridgeStamp(req);
  const locality = classifyStampedPeerLocality(
    one(req.headers["x-trouteai-peer-ip"]),
    one(req.headers["x-trouteai-via-proxy"]),
    process.env.TROUTEAI_PEER_STAMP_TOKEN
  );
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ locality }));
});
await new Promise<void>((resolve) => dashboard.listen(0, "127.0.0.1", () => resolve()));
const dashboardPort = (dashboard.address() as AddressInfo).port;

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
const apiPort = await freePort();

delete process.env.TROUTEAI_PORT;
process.env.PORT = String(dashboardPort);
process.env.DASHBOARD_PORT = String(dashboardPort);
process.env.API_PORT = String(apiPort);
process.env.API_HOST = "127.0.0.1";

const { initApiBridgeServer } = await import("../../src/lib/apiBridgeServer.ts");
initApiBridgeServer();
for (let i = 0; i < 100 && !globalThis.__trouteaiApiBridgeStarted; i++) {
  await new Promise((r) => setTimeout(r, 50));
}
check("the API bridge listens on its own port", globalThis.__trouteaiApiBridgeStarted === true);

function ask(port: number, path: string, headers: Record<string, string>) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const r = http.request(
      { host: "127.0.0.1", port, path, method: "GET", headers, agent: false },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode || 0, body }));
      }
    );
    r.on("error", reject);
    r.setTimeout(10_000, () => r.destroy(new Error("timeout")));
    r.end();
  });
}
const locality = async (port: number, headers: Record<string, string>) => {
  const { status, body } = await ask(port, "/v1/models", headers);
  try {
    return status === 200 ? String(JSON.parse(body).locality) : `status ${status}`;
  } catch {
    return `body ${body.slice(0, 80)}`;
  }
};

// Documentation names and addresses only (RFC 2606, RFC 5737).
const VISITOR_HOST = "gateway.example";
let v = await locality(dashboardPort, { host: VISITOR_HOST });
check("on the dashboard port a visitor Host is not this computer", v !== "loopback", v);
v = await locality(apiPort, { host: VISITOR_HOST });
check("on the API port a visitor Host is not this computer either", v !== "loopback", v);
v = await locality(apiPort, { host: VISITOR_HOST, "x-trouteai-peer-ip": "forged|127.0.0.1" });
check("a stamp the caller wrote itself does not make it this computer", v !== "loopback", v);
v = await locality(apiPort, { host: "127.0.0.1", "x-forwarded-for": "198.51.100.7" });
check("a call through a proxy on the API port is not this computer", v !== "loopback", v);
v = await locality(apiPort, { host: `127.0.0.1:${apiPort}` });
check("a client on this computer is still this computer (127.0.0.1)", v === "loopback", v);
v = await locality(apiPort, { host: `localhost:${apiPort}` });
check("a client on this computer is still this computer (localhost)", v === "loopback", v);
const outside = await ask(apiPort, "/api/settings", { host: `127.0.0.1:${apiPort}` });
check("a dashboard path stays closed on the API port", outside.status === 404, `${outside.status}`);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
