// The client address the authz pipeline hands to the login guard and the audit log
// (x-trouteai-client-ip). A forwarding header (X-Forwarded-For, X-Real-IP, CF-Connecting-IP)
// names the client only when TROUTEAI_TRUST_PROXY trusts the peer that sent it, the same rule
// as the IP list. Before, any caller who sent one got that address: a fresh login-guard bucket
// per attempt and a made-up address in the audit log. In-process, no server.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g9-client-ip.mts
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
const { stampPeerIp, ensurePeerStampToken } = await import("../../scripts/dev/peer-stamp.mjs");
ensurePeerStampToken();

// Documentation addresses (RFC 5737), never real hosts.
const FORGED = "203.0.113.50";
const REMOTE = "198.51.100.20";

/** The client address the pipeline passes on to the route for a login request. */
async function clientIp(peer: string, extra: Record<string, string>, host = "gateway.example") {
  const nodeReq = { headers: { host, ...extra }, socket: { remoteAddress: peer } };
  stampPeerIp(nodeReq);
  const req = new NextRequest(`http://${host}/api/auth/login`, {
    method: "POST",
    headers: nodeReq.headers as Record<string, string>,
  });
  const res = await runAuthzPipeline(req, { enforce: true });
  return res.headers.get("x-middleware-request-x-trouteai-client-ip");
}

let ip = await clientIp(REMOTE, {});
check("a direct caller is known by its own address", ip === REMOTE, `got ${ip}`);
for (const h of ["x-forwarded-for", "x-real-ip", "cf-connecting-ip"]) {
  ip = await clientIp(REMOTE, { [h]: FORGED });
  check(`a remote caller cannot name itself with ${h}`, ip === REMOTE, `got ${ip}`);
}
ip = await clientIp("127.0.0.1", { "x-forwarded-for": FORGED });
check("a forwarding header through this computer without TROUTEAI_TRUST_PROXY is ignored", ip === "127.0.0.1", `got ${ip}`);

// Five failed sign-ins from one caller with five forged addresses: all count for that caller.
const seen = new Set<string | null>();
for (let i = 1; i <= 5; i++) seen.add(await clientIp(REMOTE, { "x-forwarded-for": `203.0.113.${i}` }));
check("five forged addresses give one login-guard bucket", seen.size === 1 && seen.has(REMOTE), `buckets ${[...seen].join(" ")}`);

process.env.TROUTEAI_TRUST_PROXY = "loopback";
ip = await clientIp("127.0.0.1", { "x-forwarded-for": FORGED });
check("TROUTEAI_TRUST_PROXY=loopback: the visitor behind the proxy on this computer is named", ip === FORGED, `got ${ip}`);
ip = await clientIp(REMOTE, { "x-forwarded-for": FORGED });
check("TROUTEAI_TRUST_PROXY=loopback: a remote caller still cannot", ip === REMOTE, `got ${ip}`);
process.env.TROUTEAI_TRUST_PROXY = "private";
ip = await clientIp("192.168.1.5", { "x-forwarded-for": FORGED });
check("TROUTEAI_TRUST_PROXY=private: a proxy on the network names the visitor", ip === FORGED, `got ${ip}`);
delete process.env.TROUTEAI_TRUST_PROXY;
process.exit(failed ? 1 : 0);
