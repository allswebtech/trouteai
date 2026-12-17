// A client key that passed its check is remembered for a minute (the validation cache in
// src/lib/db/apiKeys.ts), so a request does not read its row again. The entry did not hold the
// key's expiry, so a key that expired inside that minute went on answering 200 until the entry
// aged out. This check holds: a cached key is refused the moment it expires, with the same answer
// a key that expired before it was ever checked gets; a key with time left is still answered from
// the cache without reading its row; a revoked or switched-off key is refused at once.
// In-process: the real authz pipeline and the peer stamp. Its own data folder, no server.
// Run from the repository root:
//   sh tests/checks/run.sh check-api-key-expiry-cache.mts
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

process.env.JWT_SECRET = "made-up-" + randomUUID();
process.env.API_KEY_SECRET = "made-up-" + "expiry-check-secret-" + randomUUID();
process.env.REQUIRE_API_KEY = "true";
delete process.env.TROUTEAI_API_KEY;
delete process.env.ROUTER_API_KEY;
delete process.env.TROUTEAI_TRUST_PROXY;
// A settings write may start a loopback readiness probe on the dashboard port (20017 by default,
// the port of a real gateway): point it at a port that was free a moment ago instead.
{
  const net = await import("node:net");
  const probe = net.createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", () => done()));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((done) => probe.close(() => done()));
  process.env.DASHBOARD_PORT = String(port);
  delete process.env.TROUTEAI_PORT;
}

const keys = await import("../../src/lib/db/apiKeys.ts");
const { apiKeyLookupHash } = await import("../../src/lib/db/apiKeys/lookupHash.ts");
const { getDbInstance } = await import("../../src/lib/db/core.ts");
const { runAuthzPipeline } = await import("../../src/server/authz/pipeline.ts");
const { stampPeerIp, ensurePeerStampToken } = await import("../../scripts/dev/peer-stamp.mjs");
ensurePeerStampToken();

type Made = { id: string; key: string };
let made = 0;
const make = async (expiresAt?: string) =>
  (await keys.createApiKey(
    `expiry-${++made}`,
    "fake-machine-0001",
    [],
    expiresAt ? { expiresAt } : {}
  )) as Made;

const validation = () =>
  (globalThis as { __trouteaiApiKeyCaches?: { validation?: Map<string, unknown> } })
    .__trouteaiApiKeyCaches?.validation;
const cached = (key: string) => validation()?.has(apiKeyLookupHash(key)) === true;
// Removes the row without telling the caches, so a pass afterwards can only come from the cache.
const dropRowBehindCache = (id: string) =>
  (getDbInstance() as { prepare(sql: string): { run(...a: unknown[]): unknown } })
    .prepare("DELETE FROM api_keys WHERE id = ?")
    .run(id);

const HOST = "localhost:20341";
/** A chat request through the peer stamp and the pipeline: 200 when it reaches the route. */
async function answer(key: string) {
  const headers: Record<string, string> = {
    host: HOST,
    "content-type": "application/json",
    authorization: `Bearer ${key}`,
  };
  const nodeReq = { headers, socket: { remoteAddress: "127.0.0.1" } };
  stampPeerIp(nodeReq);
  const req = new NextRequest(`http://${HOST}/api/v1/chat/completions`, {
    method: "POST",
    headers: nodeReq.headers as Record<string, string>,
    body: "{}",
  });
  const res = await runAuthzPipeline(req, { enforce: true });
  if (res.headers.get("x-middleware-next")) return { status: 200, error: "" };
  const text = await res.text();
  let error = text;
  try {
    const body = JSON.parse(text) as { error?: { message?: string; code?: string } };
    error = `${body.error?.code ?? ""} ${body.error?.message ?? ""}`.trim() || text;
  } catch {
    // not JSON: compare the raw text
  }
  return { status: res.status, error };
}
const sleepUntil = async (at: number) => {
  const wait = at - Date.now();
  if (wait > 0) await new Promise((done) => setTimeout(done, wait));
};

// ── A key that expires while its pass is cached ────────────────────────────────
// Two keys with one expiry: the first is checked (and cached) before it, the second never is.
// 5 s: room for a busy machine between making the keys and the first request.
const expiresAt = new Date(Date.now() + 5000).toISOString();
const cachedKey = await make(expiresAt);
const neverChecked = await make(expiresAt);

check("before its expiry the key passes", (await keys.validateApiKey(cachedKey.key)) === true);
check("its pass is in the validation cache", cached(cachedKey.key));
{
  const a = await answer(cachedKey.key);
  check("before its expiry a request with it reaches the route", a.status === 200, `${a.status}`);
}

await sleepUntil(Date.parse(expiresAt) + 50);

check(
  "after its expiry the cached key is refused at once (well inside the cache's minute)",
  (await keys.validateApiKey(cachedKey.key)) === false
);
check("the expired key's pass is gone from the cache", !cached(cachedKey.key));
check(
  "and it stays refused on the next look",
  (await keys.validateApiKey(cachedKey.key)) === false
);
{
  const late = await answer(cachedKey.key);
  const fresh = await answer(neverChecked.key);
  check(
    "a request with the expired, once-cached key is refused",
    late.status !== 200,
    `${late.status}`
  );
  check(
    "it gets the same answer as a key that expired before it was ever checked",
    late.status === fresh.status && late.error === fresh.error,
    `${late.status} "${late.error}" against ${fresh.status} "${fresh.error}"`
  );
  check(
    "both status checks agree as well",
    (await keys.getPresentedApiKeyStatus(cachedKey.key)) ===
      (await keys.getPresentedApiKeyStatus(neverChecked.key))
  );
}

// ── A key with time left is still answered from the cache, without its row ─────
for (const [label, expiry] of [
  ["a key without an expiry", undefined],
  ["a key that expires in an hour", new Date(Date.now() + 3_600_000).toISOString()],
] as const) {
  const k = await make(expiry);
  await keys.validateApiKey(k.key);
  dropRowBehindCache(k.id);
  check(
    `${label}: a cached pass is answered without reading the row`,
    (await keys.validateApiKey(k.key)) === true
  );
  keys.clearApiKeyCaches();
  check(
    `${label}: once the cache is cleared the removed row decides`,
    !(await keys.validateApiKey(k.key))
  );
}

// ── Revoked and switched-off keys are refused at once ──────────────────────────
{
  const k = await make();
  await keys.validateApiKey(k.key);
  const before = cached(k.key);
  await keys.revokeApiKey(k.id);
  const a = await answer(k.key);
  check(
    "a revoked key is refused at once although its pass was cached",
    before && (await keys.validateApiKey(k.key)) === false && a.status === 401,
    `${a.status}`
  );
}
{
  const k = await make();
  await keys.validateApiKey(k.key);
  const before = cached(k.key);
  await keys.updateApiKeyPermissions(k.id, { isActive: false });
  const a = await answer(k.key);
  check(
    "a switched-off key is refused at once although its pass was cached",
    before && (await keys.validateApiKey(k.key)) === false && a.status === 401,
    `${a.status}`
  );
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
