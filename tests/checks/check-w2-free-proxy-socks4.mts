// The free proxy lists hold socks4 proxies (proxifly and iplocate store them, and the Free Pool
// tab has a socks4 filter), but the proxy pool speaks only http, https and socks5 (and socks5 can
// be turned off). Adding such a proxy to the pool must fail like any proxy that does not pass its
// test: 422 "Proxy test failed" for one, a "Test failed" row in a bulk add. Before, the address
// builder threw outside the tester's own try: one add answered 500 with the dispatcher's internal
// text, and a bulk add stopped at that row with a 500 for the whole list.
// In-process, no server, no network: every proxy here fails before a connection is made, or is
// already in the pool and is not tested. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-free-proxy-socks4.mts
process.env.JWT_SECRET ||= "fake-check-jwt-secret-" + "000000000000000000000000";
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const single = await import("../../src/app/api/settings/free-proxies/[id]/add-to-pool/route.ts");
const bulk = await import("../../src/app/api/settings/free-proxies/bulk-add-to-pool/route.ts");
const { upsertFreeProxy, getFreeProxyById, markFreeProxyInPool } = await import(
  "../../src/lib/db/freeProxies.ts"
);
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");

const item = (host: string, type: "http" | "socks4" | "socks5") => ({
  source: "proxifly" as const,
  host,
  port: 1080,
  type,
  countryCode: null,
  qualityScore: 50,
  latencyMs: null,
  anonymity: null,
  lastValidated: null,
});
const socks4 = await upsertFreeProxy(item("198.51.100.4", "socks4"));
const socks5 = await upsertFreeProxy(item("198.51.100.5", "socks5"));
const inPool = await upsertFreeProxy(item("198.51.100.6", "http"));
await markFreeProxyInPool(inPool.id, "pool-entry-alpha");

const cookie = `auth_token=${await signDashboardSession()}`;
const headers = { "content-type": "application/json", origin: "http://localhost", cookie };

async function addOne(id: string) {
  const res = await single.POST(
    new Request(`http://localhost/api/settings/free-proxies/${id}/add-to-pool`, {
      method: "POST",
      headers,
    }),
    { params: Promise.resolve({ id }) }
  );
  return { status: res.status, text: await res.text() };
}

// One socks4 proxy.
let r = await addOne(socks4.id);
check("one socks4 proxy answers 422", r.status === 422, `status ${r.status} ${r.text.slice(0, 110)}`);
check("its answer says the proxy test failed", r.text.includes("Proxy test failed"), r.text.slice(0, 110));
check("its answer carries no dispatcher text", !r.text.includes("ProxyDispatcher"), r.text.slice(0, 110));
check("the socks4 proxy is not marked in the pool", (await getFreeProxyById(socks4.id))?.inPool === false);

// One socks5 proxy while socks5 is turned off.
process.env.ENABLE_SOCKS5_PROXY = "false";
r = await addOne(socks5.id);
check("a socks5 proxy with socks5 off answers 422", r.status === 422, `status ${r.status} ${r.text.slice(0, 110)}`);
delete process.env.ENABLE_SOCKS5_PROXY;

// A bulk add: the socks4 row first, then a proxy already in the pool.
const res = await bulk.POST(
  new Request("http://localhost/api/settings/free-proxies/bulk-add-to-pool", {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: [socks4.id, inPool.id] }),
  })
);
const text = await res.text();
check("a bulk add with a socks4 row answers 200", res.status === 200, `status ${res.status} ${text.slice(0, 110)}`);
let body: { succeeded?: number; failed?: number; results?: Array<{ id: string; success: boolean; error?: string }> } = {};
try {
  body = JSON.parse(text);
} catch {}
const row = (id: string) => body.results?.find((x) => x.id === id);
check(
  "the socks4 row reads Test failed",
  row(socks4.id)?.success === false && row(socks4.id)?.error === "Test failed",
  JSON.stringify(row(socks4.id) ?? null)
);
check("the row after it is still handled", row(inPool.id)?.success === true, JSON.stringify(row(inPool.id) ?? null));
check("the counts are 1 and 1", body.succeeded === 1 && body.failed === 1, `${body.succeeded}/${body.failed}`);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
