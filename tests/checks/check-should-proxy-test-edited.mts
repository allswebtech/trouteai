// POST /api/settings/proxy/test with a proxyId (the proxy form tests a saved proxy): the host and
// port of the body were replaced by the stored ones, so a host or port edited but not saved was
// never tested. The body's address is tested now. The stored login is kept when the body carries
// none, and is sent only to the stored address (the rule of check-w2-proxy-test-host.mts): a
// changed address gets only a login the body carries. A masked password ("***") keeps the stored
// one, and a stored port of 0 or empty counts as 8080, as the registry sends it. Two fake proxies on loopback that never
// forward anything; no network. Run from the repository root:
//   sh tests/checks/run.sh check-should-proxy-test-edited.mts
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";

process.env.JWT_SECRET ||= "fake-check-jwt-secret-" + "000000000000000000000000";
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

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
const edited = fakeProxy();
const savedPort = await listen(saved.server);
const editedPort = await listen(edited.server);

const { POST } = await import("../../src/app/api/settings/proxy/test/route.ts");
const { createProxy } = await import("../../src/lib/db/proxies.ts");
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");

const user = "alpha";
const pass = "made-up-" + "saved-pass";
const b64 = (u: string, p: string) => Buffer.from(`${u}:${p}`).toString("base64");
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
const reset = () => {
  saved.seen.length = 0;
  edited.seen.length = 0;
};

// An edited port, no login in the body.
let r = await test({ proxyId: stored!.id, proxy: { type: "http", host: "127.0.0.1", port: String(editedPort) } });
check("an edited port answers 200", r.status === 200, `status ${r.status}`);
check("the edited port is tested", edited.seen.length > 0, `${edited.seen.length} requests there`);
check("the saved port is not tested instead", saved.seen.length === 0, `${saved.seen.length} requests there`);
check(
  "the edited address does not receive the stored login",
  !edited.seen.some((h) => h.includes(b64(user, pass))),
  edited.seen.join(",")
);

// An edited port with a masked password: still no stored login there.
reset();
r = await test({
  proxyId: stored!.id,
  proxy: { type: "http", host: "127.0.0.1", port: String(editedPort), username: "", password: "***" },
});
check(
  "a masked password does not send the stored login to the edited address",
  edited.seen.length > 0 && !edited.seen.some((h) => h.includes(b64(user, pass))),
  `${edited.seen.length} requests`
);

// An edited port with a new login in the body: that login is used.
reset();
const newPass = "made-up-" + "new-pass";
r = await test({
  proxyId: stored!.id,
  proxy: { type: "http", host: "127.0.0.1", port: String(editedPort), username: "bravo", password: newPass },
});
check(
  "a login carried in the body is sent to the edited address",
  edited.seen.includes("Basic " + b64("bravo", newPass)),
  `${edited.seen.length} requests`
);

// The stored address with no login in the body: the saved login is kept.
reset();
r = await test({ proxyId: stored!.id, proxy: { type: "http", host: "127.0.0.1", port: String(savedPort) } });
check(
  "the stored address keeps the saved login when the body carries none",
  saved.seen.includes("Basic " + b64(user, pass)),
  `${saved.seen.length} requests`
);
check("the answer carries no password", !r.text.includes(pass));

// The stored address with the user name and a masked password ("***", as the list shows it):
// the mask means keep the stored password, as the save path does.
reset();
r = await test({
  proxyId: stored!.id,
  proxy: { type: "http", host: "127.0.0.1", port: String(savedPort), username: user, password: "***" },
});
check(
  "a masked password at the stored address sends the stored password, not ***",
  saved.seen.includes("Basic " + b64(user, pass)) && !saved.seen.includes("Basic " + b64(user, "***")),
  saved.seen.join(",")
);

// A stored row whose port is 0 or empty: the registry sends it as 8080, and it is the same address.
const { savedProxyTestTarget } = await import("../../src/app/api/settings/proxy/test/savedProxyTarget.ts");
for (const storedPort of [0, "", null]) {
  const t = savedProxyTestTarget(
    { type: "http", host: "proxy.example", port: "8080" },
    { type: "http", host: "proxy.example", port: storedPort, username: user, password: pass }
  );
  check(
    `a stored port ${JSON.stringify(storedPort)} tested as 8080 keeps the stored login`,
    t.sameAddress && t.proxy.username === user && t.proxy.password === pass,
    JSON.stringify({ same: t.sameAddress, user: t.proxy.username })
  );
}
{
  const t = savedProxyTestTarget(
    { type: "http", host: "proxy.example", port: "9090" },
    { type: "http", host: "proxy.example", port: 0, username: user, password: pass }
  );
  check("another port is still another address, without the stored login", !t.sameAddress && t.proxy.password === "");
}

saved.server.close();
edited.server.close();
process.exit(failed ? 1 : 0);
