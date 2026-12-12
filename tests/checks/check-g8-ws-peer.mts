// The operator's IP allow and block list on WebSocket upgrades and on HTTP. The WebSocket bridges
// (/v1/ws and the Responses WebSocket) serve an upgrade by calling the app again over loopback;
// the list must still be decided by the real TCP peer of the upgrade, and a client's own
// X-Forwarded-For must not unblock it unless TROUTEAI_TRUST_PROXY names the proxy in front.
// In-process: the real authz pipeline and the real bridges; the loopback hop between them is
// stamped as scripts/dev/run-next.mjs stamps it. No server, no network. Run from the root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g8-ws-peer.mts
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { NextRequest } from "next/server";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

process.env.TROUTEAI_WS_BRIDGE_SECRET = ["bridge", "check", String(process.pid)].join("-");
delete process.env.TROUTEAI_TRUST_PROXY;

const { runAuthzPipeline } = await import("../../src/server/authz/pipeline.ts");
const { configureIPFilter } = await import("@trouteai/open-sse/services/ipFilter.ts");
const { stampPeerIp, ensurePeerStampToken, PEER_IP_HEADER, VIA_PROXY_HEADER } =
  await import("../../scripts/dev/peer-stamp.mjs");
const { createTrouteaiWsBridge } = await import("../../scripts/dev/v1-ws-bridge.mjs");
const { createResponsesWsProxy } = await import("../../scripts/dev/responses-ws-proxy.mjs");
// The inner hop: what run-next.mjs does with a request that reaches it over loopback.
const forward = await import("../../scripts/dev/ws-peer-forward.mjs").catch(() => null);
const innerStamp: (req: unknown) => void = forward?.stampPeerIpKeepingBridgeStamp ?? stampPeerIp;
ensurePeerStampToken();

// Documentation addresses (RFC 5737), never real hosts.
const BLOCKED = "203.0.113.9";
const OTHER = "198.51.100.7";
const ALLOWED_PEER = "198.51.100.20";
const PUBLIC_HOST = "gateway.example";

function blacklist(...ips: string[]) {
  configureIPFilter({ enabled: true, mode: "blacklist", blacklist: ips, whitelist: [] });
}
function whitelist(...ips: string[]) {
  configureIPFilter({ enabled: true, mode: "whitelist", blacklist: [], whitelist: ips });
}

/** One request through the stamp and the pipeline, as the built server runs it. */
async function throughPipeline(
  url: string,
  method: string,
  headers: Record<string, string>,
  socketAddress: string,
  stamp: (req: unknown) => void
): Promise<Response> {
  const nodeReq = { headers: { ...headers }, socket: { remoteAddress: socketAddress } };
  stamp(nodeReq);
  const req = new NextRequest(url, { method, headers: nodeReq.headers as Record<string, string> });
  const res = await runAuthzPipeline(req, { enforce: true });
  if (res.headers.get("x-middleware-next")) {
    // Let through: the route itself answers; for this check a plain "ok" is enough.
    // The route's answer carries its Origin verdict; the bridge upgrades only on originChecked.
    return Response.json({
      ok: true,
      originChecked: true,
      path: "/v1/ws",
      wsAuth: false,
      authenticated: false,
    });
  }
  return res;
}

/** The bridge's call back into the app over loopback (fetchImpl of both bridges). */
async function loopbackFetch(input: unknown, init: { method?: string; headers?: unknown } = {}) {
  const url = new URL(String(input));
  const headers: Record<string, string> = { host: url.host };
  for (const [k, v] of new Headers((init.headers || {}) as HeadersInit).entries()) headers[k] = v;
  return throughPipeline(url.href, init.method || "GET", headers, "127.0.0.1", innerStamp);
}

function fakeSocket() {
  const s = new EventEmitter() as EventEmitter & Record<string, any>;
  s.written = "";
  s.writable = true;
  s.destroyed = false;
  s.write = (d: unknown) => {
    s.written += Buffer.isBuffer(d) ? d.toString("latin1") : String(d);
    return true;
  };
  s.end = (d?: unknown) => {
    if (d) s.write(d);
    s.writable = false;
  };
  s.destroy = () => {
    s.destroyed = true;
  };
  s.setNoDelay = () => {};
  s.unshift = () => {};
  return s;
}

const v1Bridge = createTrouteaiWsBridge({
  baseUrl: "http://127.0.0.1:20999",
  fetchImpl: loopbackFetch,
});
const responsesProxy = createResponsesWsProxy({
  baseUrl: "http://127.0.0.1:20999",
  bridgeSecret: process.env.TROUTEAI_WS_BRIDGE_SECRET,
  fetchImpl: loopbackFetch,
  wsFactory: async () => ({ send() {}, close() {} }),
});

/** Open an upgrade as a client at `peer` would; returns the first status line written. */
async function upgrade(
  which: "v1" | "responses",
  peer: string,
  extra: Record<string, string> = {},
  host = PUBLIC_HOST
): Promise<string> {
  const req = {
    url: which === "v1" ? "/v1/ws" : "/v1/responses",
    headers: {
      host,
      upgrade: "websocket",
      connection: "Upgrade",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      "sec-websocket-version": "13",
      ...extra,
    } as Record<string, string>,
    socket: { remoteAddress: peer },
  };
  // run-next.mjs stamps the upgrade request with its real TCP peer before a bridge sees it.
  stampPeerIp(req);
  const socket = fakeSocket();
  const handled =
    which === "v1"
      ? await v1Bridge.handleUpgrade(req as never, socket as never, Buffer.alloc(0))
      : await responsesProxy.handleUpgrade(req as never, socket as never, Buffer.alloc(0));
  socket.emit("close");
  return handled ? String(socket.written).split("\r\n")[0] : "not handled";
}

const refused = (line: string) => line.startsWith("HTTP/1.1 403");
const opened = (line: string) => line.startsWith("HTTP/1.1 101");

// The HTTP decision itself is check-g8-ip-forwarded.mts.

// ── WebSocket upgrades through both bridges ──────────────────────────────────────────────────
for (const which of ["v1", "responses"] as const) {
  blacklist(BLOCKED);
  let line = await upgrade(which, BLOCKED);
  check(`${which} upgrade: a blocked peer is refused at the upgrade`, refused(line), line);
  line = await upgrade(which, BLOCKED, { "x-forwarded-for": OTHER });
  check(`${which} upgrade: a forged X-Forwarded-For does not unblock`, refused(line), line);
  line = await upgrade(which, ALLOWED_PEER);
  check(`${which} upgrade: a peer not on the list still connects`, opened(line), line);
  line = await upgrade(which, "127.0.0.1", {}, "localhost:20128");
  check(`${which} upgrade: this computer still connects`, opened(line), line);

  whitelist(OTHER);
  line = await upgrade(which, BLOCKED, { "x-forwarded-for": OTHER });
  check(`${which} upgrade whitelist: a forged allowed address does not admit`, refused(line), line);

  process.env.TROUTEAI_TRUST_PROXY = "loopback";
  line = await upgrade(which, "127.0.0.1", { "x-forwarded-for": OTHER });
  check(
    `${which} upgrade, trusted proxy: the forwarded allowed address connects`,
    opened(line),
    line
  );
  line = await upgrade(which, "127.0.0.1", { "x-forwarded-for": BLOCKED });
  check(
    `${which} upgrade, trusted proxy: a forwarded address off the list is refused`,
    refused(line),
    line
  );
  delete process.env.TROUTEAI_TRUST_PROXY;
}

// ── The inner hop keeps only a stamp this process made ───────────────────────────────────────
const token = ensurePeerStampToken();
const forged = {
  headers: {
    host: "127.0.0.1:20999",
    [PEER_IP_HEADER]: `wrong|${OTHER}`,
    [VIA_PROXY_HEADER]: "wrong|1",
  },
  socket: { remoteAddress: "127.0.0.1" },
};
innerStamp(forged);
check(
  "a stamp with a wrong token is replaced by the real loopback peer",
  forged.headers[PEER_IP_HEADER] === `${token}|127.0.0.1`,
  String(forged.headers[PEER_IP_HEADER]).split("|")[1]
);
const remote = {
  headers: {
    host: PUBLIC_HOST,
    [PEER_IP_HEADER]: `${token}|127.0.0.1`,
    [VIA_PROXY_HEADER]: `${token}|0`,
  },
  socket: { remoteAddress: BLOCKED },
};
innerStamp(remote);
check(
  "a stamp is kept only from a loopback socket",
  remote.headers[PEER_IP_HEADER] === `${token}|${BLOCKED}`,
  String(remote.headers[PEER_IP_HEADER]).split("|")[1]
);

// ── run-next.mjs wires it: the upgrade is stamped, the inner hop keeps the bridge's stamp ────
const runNext = fs.readFileSync(new URL("../../scripts/dev/run-next.mjs", import.meta.url), "utf8");
const onUpgrade = runNext.slice(
  runNext.indexOf("const onUpgrade"),
  runNext.indexOf('server.on("upgrade"')
);
check(
  "run-next.mjs stamps the upgrade request with its TCP peer",
  /stampPeerIp\(req\)/.test(onUpgrade),
  "onUpgrade"
);
check(
  "run-next.mjs keeps a bridge's stamp on the loopback hop",
  /stampPeerIpKeepingBridgeStamp\(req\)/.test(runNext),
  "requestListener"
);

process.exit(failed > 0 ? 1 : 0);
