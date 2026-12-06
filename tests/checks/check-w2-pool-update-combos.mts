// PATCH /api/quota/pools/[id] with new member connections or a new group first removes the
// pool's quota combos (qtSd/<group>/<provider>/<model>), then updates the pool, then makes the
// combos again. When the update is refused (members of two providers: "A quota pool must use a
// single provider"), the pool is left as it was, but its combos stayed removed: every API key
// that uses those models lost them until the pool was edited again. A refused update must leave
// the combos as they were; a working update gives the same answer and combos as before.
// In-process, no server, no network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-pool-update-combos.mts
process.env.JWT_SECRET ||= "fake-check-jwt-secret-" + "000000000000000000000000";
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const route = await import("../../src/app/api/quota/pools/[id]/route.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
const { createPool, getPool } = await import("../../src/lib/db/quotaPools.ts");
const { getCombos } = await import("../../src/lib/db/combos.ts");
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");

const conn = async (provider: string, name: string) =>
  (await createProviderConnection({
    provider,
    authType: "apikey",
    name,
    apiKey: `fake-${provider}-` + `${name}-0000`,
    isActive: true,
  })) as { id: string };
const kimiA = await conn("kimi", "shop-a");
const kimiB = await conn("kimi", "shop-b");
const deepseek = await conn("deepseek", "shop-c");

const quotaComboNames = async () =>
  ((await getCombos()) as Array<{ name?: unknown }>)
    .map((c) => (typeof c.name === "string" ? c.name : ""))
    .filter((n) => n.startsWith("qtSd/"))
    .sort();
const settle = async (want: (names: string[]) => boolean) => {
  // createPool and updatePool start the combo sync without waiting for it.
  for (let i = 0; i < 40; i++) {
    const names = await quotaComboNames();
    if (want(names)) return names;
    await new Promise((r) => setTimeout(r, 50));
  }
  return quotaComboNames();
};

const pool = createPool({ connectionId: kimiA.id, name: "shop pool" });
const before = await settle((n) => n.length > 0);
check("the new pool has its quota combos", before.length > 0, `${before.length} combos`);

const cookie = `auth_token=${await signDashboardSession()}`;
async function patch(body: unknown) {
  const res = await route.PATCH(
    new Request(`http://localhost/api/quota/pools/${pool.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", origin: "http://localhost", cookie },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: pool.id }) }
  );
  return { status: res.status, text: await res.text() };
}

// A refused update: members of two providers.
let r = await patch({ connectionIds: [kimiA.id, deepseek.id] });
check(
  "members of two providers are refused",
  r.status !== 200,
  `status ${r.status} ${r.text.slice(0, 100)}`
);
check("the refusal names the reason", r.text.includes("single provider"), r.text.slice(0, 120));
check(
  "the pool keeps its members",
  JSON.stringify(getPool(pool.id)?.connectionIds) === JSON.stringify([kimiA.id])
);
await new Promise((r) => setTimeout(r, 300));
const afterRefused = await quotaComboNames();
check(
  "the pool keeps its quota combos after a refused update",
  JSON.stringify(afterRefused) === JSON.stringify(before),
  `${before.length} before, ${afterRefused.length} after`
);

// A working update: a second member of the same provider.
r = await patch({ connectionIds: [kimiA.id, kimiB.id] });
check(
  "members of one provider are saved",
  r.status === 200,
  `status ${r.status} ${r.text.slice(0, 100)}`
);
check(
  "the pool has both members",
  JSON.stringify(getPool(pool.id)?.connectionIds?.slice().sort()) ===
    JSON.stringify([kimiA.id, kimiB.id].sort())
);
const afterSaved = await settle((n) => n.length === before.length);
check(
  "the quota combos are there after a working update",
  JSON.stringify(afterSaved) === JSON.stringify(before),
  `${afterSaved.length} combos`
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
