// The custom servers remove every client copy of the headers the authz pipeline sets (the peer
// stamp, the client IP, the locality verdict, the trusted peer and client IP, the dashboard's
// local-access verdict) before Next sees a request, on every path: also on one the pipeline does
// not run on, and also on a WebSocket bridge's loopback call that keeps the upgrade's own stamp.
// The names must stay the ones of src/server/authz/headers.ts. In-process with fake requests; no
// server, no network. From the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-peer-stamp-strip.mts
const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const stamp = await import("../../scripts/dev/peer-stamp.mjs");
const { stampPeerIpKeepingBridgeStamp } = await import("../../scripts/dev/ws-peer-forward.mjs");
const authz = await import("../../src/server/authz/headers.ts");

const TOKEN = "check-peer-stamp-token-0001";
process.env.TROUTEAI_PEER_STAMP_TOKEN = TOKEN;

// Everything a remote caller could write to look trusted.
const VERDICTS = [
  stamp.CLIENT_IP_HEADER,
  stamp.PEER_LOCALITY_HEADER,
  ...stamp.PIPELINE_VERDICT_HEADERS,
];
const FORGED = "forged|203.0.113.250";
function forgedRequest(remoteAddress: string | undefined, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { host: "127.0.0.1:20221", ...extra };
  for (const name of [stamp.PEER_IP_HEADER, stamp.VIA_PROXY_HEADER, ...VERDICTS]) {
    headers[name] ??= FORGED;
  }
  return { headers, socket: remoteAddress === undefined ? {} : { remoteAddress } };
}
const leftOver = (headers: Record<string, string>) => VERDICTS.filter((n) => n in headers);

// 1. The names are the pipeline's, and every one of them is on its never-trust list.
check(
  "the three pipeline verdicts carry the names of headers.ts",
  JSON.stringify([...stamp.PIPELINE_VERDICT_HEADERS]) ===
    JSON.stringify([
      authz.AUTHZ_HEADER_TRUSTED_PEER_IP,
      authz.AUTHZ_HEADER_TRUSTED_CLIENT_IP,
      authz.AUTHZ_HEADER_DASHBOARD_LOCAL_ACCESS,
    ]),
  [...stamp.PIPELINE_VERDICT_HEADERS].join(" ")
);
check(
  "the stamp and the other verdict names match headers.ts",
  stamp.PEER_IP_HEADER === authz.PEER_IP_HEADER &&
    stamp.VIA_PROXY_HEADER === authz.VIA_PROXY_HEADER &&
    stamp.CLIENT_IP_HEADER === authz.AUTHZ_HEADER_CLIENT_IP &&
    stamp.PEER_LOCALITY_HEADER === authz.AUTHZ_HEADER_PEER_LOCALITY
);
const notTrustList = VERDICTS.filter((n) => !authz.AUTHZ_TRUSTED_HEADERS.includes(n));
check(
  "every header removed here is one the pipeline never trusts",
  notTrustList.length === 0,
  notTrustList.join(" ")
);
const pipelineSet = [
  authz.AUTHZ_HEADER_PEER_LOCALITY,
  authz.AUTHZ_HEADER_CLIENT_IP,
  authz.AUTHZ_HEADER_DASHBOARD_LOCAL_ACCESS,
  authz.AUTHZ_HEADER_TRUSTED_PEER_IP,
  authz.AUTHZ_HEADER_TRUSTED_CLIENT_IP,
];
const notRemoved = pipelineSet.filter((n) => !VERDICTS.includes(n));
check(
  "every verdict the pipeline sets for route handlers is removed here",
  notRemoved.length === 0,
  notRemoved.join(" ")
);

// 2. A direct remote request: all client copies gone, the real peer stamped with this token.
{
  const req = forgedRequest("203.0.113.9");
  stamp.stampPeerIp(req);
  check(
    "a remote request keeps no client verdict",
    leftOver(req.headers).length === 0,
    leftOver(req.headers).join(" ")
  );
  check(
    "and its peer stamp is the real socket with this process's token",
    req.headers[stamp.PEER_IP_HEADER] === `${TOKEN}|203.0.113.9`,
    req.headers[stamp.PEER_IP_HEADER]
  );
  check(
    "and the via-proxy marker is this process's, not the client's",
    req.headers[stamp.VIA_PROXY_HEADER]?.startsWith(`${TOKEN}|`) === true,
    req.headers[stamp.VIA_PROXY_HEADER]
  );
}

// 3. No socket address: nothing stamped, still nothing of the client's kept.
{
  const req = forgedRequest(undefined);
  stamp.stampPeerIp(req);
  const stamps = [stamp.PEER_IP_HEADER, stamp.VIA_PROXY_HEADER].filter((n) => n in req.headers);
  check(
    "without a socket address no client header survives",
    leftOver(req.headers).length === 0 && stamps.length === 0,
    [...leftOver(req.headers), ...stamps].join(" ")
  );
}

// 4. Upper-case client names arrive lower-cased from Node; a value list (array) is removed too.
{
  const req = forgedRequest("198.51.100.7");
  (req.headers as Record<string, unknown>)[authz.AUTHZ_HEADER_TRUSTED_CLIENT_IP] = ["a", "b"];
  stamp.stampPeerIp(req);
  check("a repeated client header (array value) is removed", leftOver(req.headers).length === 0);
}

// 5. A bridge's loopback call with this process's stamp keeps the stamp, not the verdicts.
{
  const upgradeStamp = `${TOKEN}|203.0.113.40`;
  const req = forgedRequest("127.0.0.1", {
    [stamp.PEER_IP_HEADER]: upgradeStamp,
    [stamp.VIA_PROXY_HEADER]: `${TOKEN}|0`,
  });
  stampPeerIpKeepingBridgeStamp(req);
  check(
    "a bridge call keeps the upgrade's peer stamp",
    req.headers[stamp.PEER_IP_HEADER] === upgradeStamp,
    req.headers[stamp.PEER_IP_HEADER]
  );
  check(
    "and carries no client verdict",
    leftOver(req.headers).length === 0,
    leftOver(req.headers).join(" ")
  );
}

// 6. A loopback call with a foreign token is stamped afresh, verdicts removed.
{
  const req = forgedRequest("127.0.0.1", {
    [stamp.PEER_IP_HEADER]: "other-token|203.0.113.41",
    [stamp.VIA_PROXY_HEADER]: "other-token|0",
  });
  stampPeerIpKeepingBridgeStamp(req);
  check(
    "a foreign stamp on loopback is replaced by the loopback peer",
    req.headers[stamp.PEER_IP_HEADER] === `${TOKEN}|127.0.0.1`,
    req.headers[stamp.PEER_IP_HEADER]
  );
  check("and carries no client verdict", leftOver(req.headers).length === 0);
}

// 7. Malformed input never throws (a stamping failure must not block a request).
let threw = "";
for (const bad of [null, undefined, {}, { headers: null }, { headers: {}, socket: null }]) {
  try {
    stamp.stampPeerIp(bad);
    stampPeerIpKeepingBridgeStamp(bad);
  } catch (err) {
    threw = String(err);
  }
}
check("malformed requests never throw", threw === "", threw);

write(failed ? `FAILED ${failed}` : "ALL PASS");
process.exit(failed ? 1 : 0);
