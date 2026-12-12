// safeOutboundFetch with allowRedirect: every redirect hop passes the same outbound guard as the
// first address. Before, the hops were left to fetch, so a public provider could answer 302 with
// a private or local address and the guarded request followed it there.
// No request leaves this computer: the made-up ".example" names are answered by a patched DNS
// lookup, and every connection goes to this check's own listener on a free port.
// That makes every name "rebind": the host check sees a public address, the connection gets
// 127.0.0.1. The connect-time guard refuses exactly that (its own case at the end), so the hop
// cases run on the native fetch (bypassProxyPatch), which has the same hop guard and no
// connect-time layer.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-redirect-guard.mts
import dns from "node:dns";
import http from "node:http";
import type { AddressInfo } from "node:net";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// The guard asks dns.promises.lookup; the connection asks dns.lookup. Both are answered here.
const GUARD_ANSWERS: Record<string, string> = {
  "shop.example": "203.0.113.10",
  "alpha.example": "203.0.113.11",
  "inner.example": "10.0.0.5",
};
const originalPromisesLookup = dns.promises.lookup;
const originalLookup = dns.lookup;
(dns.promises as { lookup: unknown }).lookup = async (host: string, options?: unknown) => {
  const address = GUARD_ANSWERS[host];
  if (address) return [{ address, family: 4 }];
  return (originalPromisesLookup as (h: string, o?: unknown) => Promise<unknown>)(host, options);
};
(dns as { lookup: unknown }).lookup = (host: string, options: unknown, callback?: unknown) => {
  const done = (typeof options === "function" ? options : callback) as (...a: unknown[]) => void;
  if (!GUARD_ANSWERS[host]) {
    return (originalLookup as (...a: unknown[]) => void)(host, options, callback);
  }
  const all = typeof options === "object" && options !== null && (options as { all?: boolean }).all;
  if (all) done(null, [{ address: "127.0.0.1", family: 4 }]);
  else done(null, "127.0.0.1", 4);
};

const hits: Record<string, number> = {};
const seenAuth: Record<string, string | undefined> = {};
const server = http.createServer((req, res) => {
  const host = String(req.headers.host || "").split(":")[0];
  const path = req.url || "/";
  const key = `${host}${path}`;
  hits[key] = (hits[key] || 0) + 1;
  seenAuth[key] = req.headers.authorization;
  const go = (location: string, status = 302) => {
    res.writeHead(status, { location });
    res.end();
  };
  if (path === "/to-loopback") return go(`http://127.0.0.1:${port}/secret`);
  if (path === "/to-inner") return go(`http://inner.example:${port}/secret`);
  if (path === "/to-same") return go("/models");
  if (path === "/to-alpha") return go(`http://alpha.example:${port}/models`, 301);
  if (path === "/loop") return go("/loop");
  if (path === "/to-slow-body") return go("/slow-body");
  if (path === "/to-slow-headers") return go("/slow-headers");
  if (path === "/slow-body") {
    // Headers at once, the rest of the body after the time bound of the request.
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"part":');
    setTimeout(() => res.end("1}"), 1500);
    return;
  }
  if (path === "/slow-headers") {
    setTimeout(() => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    }, 1500);
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ path, host }));
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as AddressInfo).port;

const { safeOutboundFetch } = await import("../../src/shared/network/safeOutboundFetch.ts");

const run = async (
  path: string,
  guard: "public-only" | "block-metadata" | "none",
  timeoutMs = 5000,
  bypassProxyPatch = true
) => {
  try {
    const response = await safeOutboundFetch(`http://shop.example:${port}${path}`, {
      guard,
      allowRedirect: true,
      retry: false,
      timeoutMs,
      bypassProxyPatch,
      headers: { Authorization: "Bearer " + "made-up-value" },
    });
    return { status: response.status, body: await response.text(), code: "" };
  } catch (error) {
    return { status: 0, body: "", code: String((error as { code?: string }).code || error) };
  }
};

const loop = await run("/to-loopback", "public-only");
check(
  "public-only: a 302 to 127.0.0.1 is refused",
  loop.status === 0 && loop.code === "URL_GUARD_BLOCKED",
  JSON.stringify(loop)
);
check(
  "public-only: the local address got no request",
  !hits["127.0.0.1/secret"],
  `hits ${hits["127.0.0.1/secret"] || 0}`
);

const inner = await run("/to-inner", "public-only");
check(
  "public-only: a 302 to a name that resolves to 10.0.0.5 is refused",
  inner.status === 0 && inner.code === "URL_GUARD_BLOCKED",
  JSON.stringify(inner)
);
check("public-only: that name got no request", !hits["inner.example/secret"]);

const same = await run("/to-same", "public-only");
check(
  "public-only: a 302 to a public address is still followed",
  same.status === 200 && JSON.parse(same.body || "{}").path === "/models",
  JSON.stringify(same)
);
check(
  "the authorization header stays on a same-origin hop",
  seenAuth["shop.example/models"] === "Bearer made-up-value"
);

const cross = await run("/to-alpha", "public-only");
check(
  "public-only: a 301 to another public host is still followed",
  cross.status === 200 && JSON.parse(cross.body || "{}").host === "alpha.example",
  JSON.stringify(cross)
);
check(
  "the authorization header is dropped on a cross-origin hop, as fetch does",
  seenAuth["alpha.example/models"] === undefined,
  String(seenAuth["alpha.example/models"])
);

const endless = await run("/loop", "public-only");
check(
  "an endless redirect ends with an error",
  endless.status === 0 && endless.code !== "",
  JSON.stringify(endless)
);

// The time bound covers the hops up to the last answer's headers, as one followed fetch did;
// reading that answer's body afterwards is not cut at the bound.
const slowBody = await run("/to-slow-body", "public-only", 1000);
check(
  "a body that ends after the time bound is still read whole",
  slowBody.status === 200 && slowBody.body === '{"part":1}',
  JSON.stringify(slowBody)
);
const slowHeaders = await run("/to-slow-headers", "public-only", 1000);
check(
  "a hop whose headers come after the time bound ends with TIMEOUT",
  slowHeaders.status === 0 && slowHeaders.code === "TIMEOUT",
  JSON.stringify(slowHeaders)
);

const blockMeta = await run("/to-loopback", "block-metadata");
check(
  "block-metadata: a 302 to 127.0.0.1 is followed (private hosts are allowed there)",
  blockMeta.status === 200,
  JSON.stringify(blockMeta)
);

const none = await run("/to-loopback", "none");
check(
  "guard none: a 302 to 127.0.0.1 is followed, as before",
  none.status === 200 && JSON.parse(none.body || "{}").path === "/secret",
  JSON.stringify(none)
);

// Connect time: the name passed the host check as 203.0.113.10, the connection's own lookup gives
// 127.0.0.1. The guarded lookup refuses it before any byte is sent.
const hitsBefore = hits["shop.example/models"] || 0;
const rebound = await run("/models", "public-only", 5000, false);
check(
  "public-only: a name that resolves to 127.0.0.1 at connect time is refused",
  rebound.status === 0 && rebound.code === "URL_GUARD_BLOCKED",
  JSON.stringify(rebound)
);
check(
  "public-only: the rebound connection sent no request",
  (hits["shop.example/models"] || 0) === hitsBefore
);

server.close();
(dns.promises as { lookup: unknown }).lookup = originalPromisesLookup;
(dns as { lookup: unknown }).lookup = originalLookup;
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
