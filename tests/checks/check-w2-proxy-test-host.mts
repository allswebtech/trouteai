// POST /api/settings/proxy/test with a proxyId tests a saved proxy with its stored login, which
// the proxy list hides ("***"). The host, port and type in the body overrode the stored ones, so
// the stored login was sent to any address the caller named: a proxy listening there received
// the saved user name and password in Proxy-Authorization (a relay's stored auth goes the same
// way in x-relay-auth). With a proxyId the stored login goes only to the stored address; another
// address in the body is tested without it (check-should-proxy-test-edited.mts). A test without a proxyId still uses the
// address and login of the body. In-process with two fake proxies on loopback that never forward
// anything: no network. Relays are not run here (their test always goes out over HTTPS).
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-proxy-test-host.mts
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

// A fake proxy that records the Proxy-Authorization it is sent and refuses every request.
function fakeProxy() {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(String(req.headers["proxy-authorization"] ?? ""));
    res.writeHead(407, { "proxy-authenticate": "Basic" });
    res.end();
  });
  server.on("connect", (req, socket: net.Socket) => {
    seen.push(String(req.headers["proxy-authorization"] ?? ""));
    socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic\r\n\r\n");
  });
  return { server, seen };
}
const listen = (server: net.Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port))
  );
const saved = fakeProxy();
const other = fakeProxy();
const savedPort = await listen(saved.server);
const otherPort = await listen(other.server);

const { POST } = await import("../../src/app/api/settings/proxy/test/route.ts");
const { createProxy } = await import("../../src/lib/db/proxies.ts");
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");

const user = "alpha";
const pass = "made-up-" + "saved-pass";
const basic = (u: string, p: string) => "Basic " + Buffer.from(`${u}:${p}`).toString("base64");
const stored = await createProxy({
  name: "shop saved",
  type: "http",
  host: "127.0.0.1",
  port: savedPort,
  username: user,
  password: pass,
});

const cookie = `auth_token=${await signDashboardSession()}`;
async function test(body: unknown) {
  const res = await POST(
    new Request("http://localhost/api/settings/proxy/test", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost", cookie },
      body: JSON.stringify(body),
    })
  );
  return { status: res.status, text: await res.text() };
}

// The dashboard flow: the proxyId with the stored address.
let r = await test({
  proxyId: stored!.id,
  proxy: { type: "http", host: "127.0.0.1", port: String(savedPort) },
});
check("a saved proxy test answers 200", r.status === 200, `status ${r.status}`);
check(
  "the saved proxy receives its stored login",
  saved.seen.includes(basic(user, pass)),
  `${saved.seen.length} requests`
);
check("the answer carries no password", !r.text.includes(pass));

// The proxyId with another address in the body.
saved.seen.length = 0;
r = await test({
  proxyId: stored!.id,
  proxy: { type: "http", host: "127.0.0.1", port: String(otherPort) },
});
check("a saved proxy test with another port answers 200", r.status === 200, `status ${r.status}`);
check(
  "the other address does not receive the stored login",
  !other.seen.some((h) => h.includes(Buffer.from(`${user}:${pass}`).toString("base64"))),
  `${other.seen.length} requests there`
);
check(
  "the address of the body is tested, without the stored login",
  other.seen.length > 0 && saved.seen.length === 0,
  `${other.seen.length} requests there, ${saved.seen.length} at the stored address`
);

// Without a proxyId the body is tested as given, with its own login.
other.seen.length = 0;
const ownPass = "made-up-" + "own-pass";
r = await test({
  proxy: {
    type: "http",
    host: "127.0.0.1",
    port: String(otherPort),
    username: "bravo",
    password: ownPass,
  },
});
check("a test without a proxyId answers 200", r.status === 200, `status ${r.status}`);
check(
  "its address receives the login of the body",
  other.seen.includes(basic("bravo", ownPass)),
  `${other.seen.length} requests`
);

saved.server.close();
other.server.close();
write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
