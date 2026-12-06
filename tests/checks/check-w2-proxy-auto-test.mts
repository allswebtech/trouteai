// POST /api/settings/proxies/auto-test ("Test All" on the Proxies page) probes every proxy of the
// pool. A proxy that needs a login is probed with its login, so a working one is reported alive.
// A relay proxy (Vercel, Deno, Cloudflare) is no HTTP proxy and cannot be probed this way, so it
// is left out: it is neither reported dead nor removed by autoRemove. A proxy that does not answer
// is still reported dead and removed by autoRemove. The answer never carries a proxy password.
// In-process with two fake proxies and a fake target on loopback: no network.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-proxy-auto-test.mts
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";

process.env.JWT_SECRET ||= "fake-check-jwt-secret-" + "000000000000000000000000";
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const listen = (server: net.Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port))
  );

const target = http.createServer((_req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end('{"origin":"203.0.113.9"}');
});
const targetPort = await listen(target);

const user = "alpha";
const pass = "made-up-" + "proxy-pass";
const expectedAuth = "Basic " + Buffer.from(`${user}:${pass}`).toString("base64");

// A CONNECT proxy; with needLogin it answers 407 unless the right Proxy-Authorization is sent.
function fakeProxy(needLogin: boolean) {
  const server = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  server.on("connect", (req, socket: net.Socket, head: Buffer) => {
    if (needLogin && req.headers["proxy-authorization"] !== expectedAuth) {
      socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic\r\n\r\n");
      return;
    }
    const [host, port] = String(req.url).split(":");
    const upstream = net.connect(Number(port), host, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  return server;
}
const loginProxy = fakeProxy(true);
const openProxy = fakeProxy(false);
const loginPort = await listen(loginProxy);
const openPort = await listen(openProxy);
const closed = net.createServer();
const deadPort = await listen(closed);
await new Promise((r) => closed.close(r));

process.env.PROXY_HEALTH_TEST_URL = `http://127.0.0.1:${targetPort}/ip`;
delete process.env.PROXY_HEALTH_AUTO_DEACTIVATE;
const { POST } = await import("../../src/app/api/settings/proxies/auto-test/route.ts");
const { createProxy, getProxyById } = await import("../../src/lib/db/proxies.ts");
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");

const withLogin = await createProxy({
  name: "shop login",
  type: "http",
  host: "127.0.0.1",
  port: loginPort,
  username: user,
  password: pass,
});
const open = await createProxy({ name: "shop open", type: "http", host: "127.0.0.1", port: openPort });
const dead = await createProxy({ name: "shop dead", type: "http", host: "127.0.0.1", port: deadPort });
const relay = await createProxy({
  name: "Vercel Relay (example)",
  type: "vercel",
  host: "example-relay.vercel.app",
  port: 443,
  notes: JSON.stringify({ relayAuth: "made-up-" + "relay" }),
  source: "vercel-relay",
});
const ids = [withLogin!.id, open!.id, dead!.id, relay!.id];

const cookie = `auth_token=${await signDashboardSession()}`;
async function autoTest(body: unknown) {
  const res = await POST(
    new Request("http://localhost/api/settings/proxies/auto-test", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost", cookie },
      body: JSON.stringify(body),
    })
  );
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as any };
}
const resultOf = (r: any, id: string) =>
  (r.body?.results ?? []).find((x: any) => x.proxyId === id) as any;

let r = await autoTest({ ids });
check("Test All answers 200", r.status === 200, `status ${r.status}`);
check("an open proxy is alive", resultOf(r, open!.id)?.alive === true, JSON.stringify(resultOf(r, open!.id)));
check(
  "a working proxy that needs a login is alive",
  resultOf(r, withLogin!.id)?.alive === true,
  JSON.stringify(resultOf(r, withLogin!.id))
);
check(
  "a proxy that does not answer is dead",
  resultOf(r, dead!.id)?.alive === false,
  JSON.stringify(resultOf(r, dead!.id))
);
check(
  "a relay proxy is not reported dead",
  resultOf(r, relay!.id)?.alive !== false,
  JSON.stringify(resultOf(r, relay!.id))
);
check("the answer carries no proxy password", !r.text.includes(pass), r.text.slice(0, 120));

r = await autoTest({ ids, autoRemove: true });
check("autoRemove removes the proxy that does not answer", !(await getProxyById(dead!.id)), r.text.slice(0, 160));
check("autoRemove keeps the working proxy with a login", !!(await getProxyById(withLogin!.id)));
check("autoRemove keeps the open proxy", !!(await getProxyById(open!.id)));
check("autoRemove keeps the relay proxy", !!(await getProxyById(relay!.id)));

for (const s of [target, loginProxy, openProxy]) {
  s.closeAllConnections?.();
  s.close();
}
write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
