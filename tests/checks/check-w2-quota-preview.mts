// GET /api/quota/preview is the dry run of the quota check a chat request meets. The chat path
// passes the connection's provider, so a pool whose plan comes from the built-in catalog (no plan
// saved for the connection) is held to that plan. The preview passed an empty provider name: it
// found no plan and answered "allow" while the same key was already blocked on chat, and a block
// text read "on " with no name. The preview must give the same decision as the chat path.
// In-process, no server, no network: the usage fetch for the saturation signal is replaced.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-quota-preview.mts
process.env.JWT_SECRET ||= "fake-check-jwt-secret-" + "000000000000000000000000";
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { GET } = await import("../../src/app/api/quota/preview/route.ts");
const { enforceQuotaShare } = await import("../../src/lib/quota/enforce.ts");
const { __setGenericUsageFetcherForTests } = await import("../../src/lib/quota/saturationSignals.ts");
const { getQuotaStore } = await import("../../src/lib/quota/storeFactory.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
const { createPool } = await import("../../src/lib/db/quotaPools.ts");
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");

__setGenericUsageFetcherForTests(async () => null);

const conn = (await createProviderConnection({
  provider: "kimi",
  authType: "apikey",
  name: "shop-kimi",
  apiKey: "fake-kimi-" + "value-0000",
  isActive: true,
})) as { id: string };
const apiKeyId = "key-alpha";
const pool = createPool({
  connectionId: conn.id,
  name: "shop pool",
  allocations: [{ apiKeyId, weight: 100, policy: "hard" }],
});

// The kimi catalog plan is 1500 requests an hour: use them all.
const store = await getQuotaStore();
await store.consume(apiKeyId, { poolId: pool.id, unit: "requests", window: "hourly" }, 1500);

// What a chat request with this key meets (chatCore passes the provider of the connection).
const chat = await enforceQuotaShare({
  apiKeyId,
  connectionId: conn.id,
  provider: "kimi",
  estimatedCost: {},
});
check("the chat path blocks the key", chat.kind === "block", JSON.stringify(chat));

const cookie = `auth_token=${await signDashboardSession()}`;
const res = await GET(
  new Request(`http://localhost/api/quota/preview?apiKeyId=${apiKeyId}&poolId=${pool.id}`, {
    headers: { origin: "http://localhost", cookie },
  })
);
const text = await res.text();
check("the preview answers 200", res.status === 200, `status ${res.status}`);
let decision: { kind?: string; reason?: string } = {};
try {
  decision = (JSON.parse(text) as { decision?: typeof decision }).decision ?? {};
} catch {}
check("the preview gives the same decision", decision.kind === chat.kind, text.slice(0, 160));
check(
  "the preview names the provider in its reason",
  typeof decision.reason === "string" && decision.reason.includes("kimi"),
  String(decision.reason)
);

// A key outside the pool meets no quota.
const other = await enforceQuotaShare({
  apiKeyId: "key-bravo",
  connectionId: conn.id,
  provider: "kimi",
  estimatedCost: {},
});
check("a key outside the pool is allowed", other.kind === "allow", JSON.stringify(other));

__setGenericUsageFetcherForTests(null);
write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
