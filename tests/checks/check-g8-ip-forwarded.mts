// The operator's IP allow and block list on HTTP. The list is decided by the real TCP peer; a
// forwarding header (X-Forwarded-For, X-Real-IP, CF-Connecting-IP) names the client only when
// TROUTEAI_TRUST_PROXY trusts the peer that sent it (loopback, or loopback and LAN). Any other
// caller writes these headers itself, so they must not unblock it or admit it.
// In-process: the peer stamp of scripts/dev/run-next.mjs and the real authz pipeline. No server.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g8-ip-forwarded.mts
import { NextRequest } from "next/server";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

delete process.env.TROUTEAI_TRUST_PROXY;
const { runAuthzPipeline } = await import("../../src/server/authz/pipeline.ts");
const { configureIPFilter } = await import("@trouteai/open-sse/services/ipFilter.ts");
const { stampPeerIp, ensurePeerStampToken } = await import("../../scripts/dev/peer-stamp.mjs");
ensurePeerStampToken();

// Documentation addresses (RFC 5737), never real hosts.
const BLOCKED = "203.0.113.9";
const OTHER = "198.51.100.7";
const FREE_PEER = "198.51.100.20";
const LAN_PEER = "192.168.1.5";
const PUBLIC_HOST = "gateway.example";

const blacklist = (...ips: string[]) =>
  configureIPFilter({ enabled: true, mode: "blacklist", blacklist: ips, whitelist: [] });
const whitelist = (...ips: string[]) =>
  configureIPFilter({ enabled: true, mode: "whitelist", blacklist: [], whitelist: ips });

/** A request through the peer stamp and the pipeline, as the built server runs it; the status. */
async function status(peer: string, extra: Record<string, string> = {}, host = PUBLIC_HOST) {
  const nodeReq = { headers: { host, ...extra }, socket: { remoteAddress: peer } };
  stampPeerIp(nodeReq);
  const req = new NextRequest(`http://${host}/api/v1/ws?handshake=1`, {
    headers: nodeReq.headers as Record<string, string>,
  });
  const res = await runAuthzPipeline(req, { enforce: true });
  return res.headers.get("x-middleware-next") ? 200 : res.status;
}

blacklist(BLOCKED);
let s = await status(BLOCKED);
check("a blocked peer is refused", s === 403, `status ${s}`);
s = await status(BLOCKED, { "x-forwarded-for": OTHER });
check("a forged X-Forwarded-For does not unblock a blocked peer", s === 403, `status ${s}`);
s = await status(BLOCKED, { "x-real-ip": OTHER });
check("nor a forged X-Real-IP", s === 403, `status ${s}`);
s = await status(BLOCKED, { "cf-connecting-ip": OTHER });
check("nor a forged CF-Connecting-IP", s === 403, `status ${s}`);
s = await status(FREE_PEER);
check("a peer not on the block list is let through", s === 200, `status ${s}`);
s = await status(FREE_PEER, { "x-forwarded-for": OTHER });
check("and with a forwarding header of its own too", s === 200, `status ${s}`);
s = await status("127.0.0.1", {}, "localhost:20128");
check("this computer itself is never refused", s === 200, `status ${s}`);
// Without TROUTEAI_TRUST_PROXY a forwarded address still counts where it refuses (as before),
// so a block list behind a proxy keeps working; it can only make the answer stricter.
s = await status("127.0.0.1", { "x-forwarded-for": BLOCKED });
check(
  "no TROUTEAI_TRUST_PROXY: a blocked forwarded address behind a loopback proxy is still refused",
  s === 403,
  `status ${s}`
);
s = await status(FREE_PEER, { "x-forwarded-for": BLOCKED });
check("a free peer that names a blocked address is refused (as before)", s === 403, `status ${s}`);

whitelist(OTHER);
s = await status(BLOCKED, { "x-forwarded-for": OTHER });
check("allow list: a forged allowed X-Forwarded-For does not admit", s === 403, `status ${s}`);
s = await status(OTHER);
check("allow list: the allowed peer itself is let through", s === 200, `status ${s}`);
s = await status("127.0.0.1", { "x-forwarded-for": OTHER });
check(
  "allow list, no TROUTEAI_TRUST_PROXY: a loopback proxy's header is not trusted either",
  s === 403,
  `status ${s}`
);

process.env.TROUTEAI_TRUST_PROXY = "loopback";
s = await status("127.0.0.1", { "x-forwarded-for": OTHER });
check(
  "TROUTEAI_TRUST_PROXY=loopback: the loopback proxy's forwarded address decides",
  s === 200,
  `status ${s}`
);
s = await status("127.0.0.1", { "x-forwarded-for": BLOCKED });
check(
  "TROUTEAI_TRUST_PROXY=loopback: a forwarded address off the list is refused",
  s === 403,
  `status ${s}`
);
s = await status(BLOCKED, { "x-forwarded-for": OTHER });
check(
  "TROUTEAI_TRUST_PROXY=loopback: a public peer's own header still does not admit",
  s === 403,
  `status ${s}`
);
s = await status(LAN_PEER, { "x-forwarded-for": OTHER });
check(
  "TROUTEAI_TRUST_PROXY=loopback: a LAN peer's header is not trusted",
  s === 403,
  `status ${s}`
);

process.env.TROUTEAI_TRUST_PROXY = "private";
s = await status(LAN_PEER, { "x-forwarded-for": OTHER });
check(
  "TROUTEAI_TRUST_PROXY=private: a LAN proxy's forwarded address decides",
  s === 200,
  `status ${s}`
);
s = await status(BLOCKED, { "x-forwarded-for": OTHER });
check(
  "TROUTEAI_TRUST_PROXY=private: a public peer's own header still does not admit",
  s === 403,
  `status ${s}`
);
delete process.env.TROUTEAI_TRUST_PROXY;

process.exit(failed > 0 ? 1 : 0);
