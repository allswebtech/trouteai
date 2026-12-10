// A provider's accounts keep one order even when two of them were written in the same
// millisecond. Moving an account to a place (a priority another account has) puts it there, by
// an edit, by adding it again, or by a new account with that priority; reading the list twice
// gives the same order; rows with equal priority and time come in id order.
// The clock is frozen, so every write lands in the same millisecond. In-process, made-up keys.
// Run from the repository root:
//   sh tests/checks/run.sh check-handoff-src-account-order-ties.mts
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { createProviderConnection, updateProviderConnection, getProviderConnections } =
  await import("../../src/lib/db/providers.ts");
const { getDbInstance } = await import("../../src/lib/db/core.ts");
const { invalidateDbCache } = await import("../../src/lib/db/readCache.ts");

// Freeze the clock: `new Date()` and `Date.now()` return one instant from here on.
const RealDate = Date;
const FROZEN = RealDate.parse("2026-01-02T03:04:05.006Z");
class FrozenDate extends RealDate {
  constructor(...args: unknown[]) {
    super(...((args.length ? args : [FROZEN]) as [number]));
  }
  static now() {
    return FROZEN;
  }
}
globalThis.Date = FrozenDate as DateConstructor;

const names: Record<string, string> = {};
const add = async (name: string, priority?: number) => {
  const conn = (await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    name,
    apiKey: "sk-" + "made-up-" + name,
    isActive: true,
    ...(priority === undefined ? {} : { priority }),
  })) as { id: string };
  names[conn.id] = name;
  return conn.id;
};
const order = async () =>
  ((await getProviderConnections({ provider: "openai" })) as Array<{ id: string }>)
    .map((c) => names[c.id])
    .join(",");

const a = await add("alpha");
await add("beta");
const c = await add("gamma");
check("three accounts in the order they were added", (await order()) === "alpha,beta,gamma");

await updateProviderConnection(c, { priority: 1 });
check(
  "an edit that moves gamma to place 1 puts it first",
  (await order()) === "gamma,alpha,beta",
  await order()
);

await add("beta", 1);
check(
  "adding beta again with place 1 puts it first",
  (await order()) === "beta,gamma,alpha",
  await order()
);

await updateProviderConnection(a, { priority: 2 });
check("an edit that moves alpha to place 2", (await order()) === "beta,alpha,gamma", await order());

await add("delta", 1);
check(
  "a new account with place 1 goes first",
  (await order()) === "delta,beta,alpha,gamma",
  await order()
);

// Adding an account again in the same millisecond, many times: it keeps its place, and the
// others keep theirs, every time.
let steady = true;
let seen = "";
for (let i = 0; i < 40; i++) {
  await add("alpha");
  const now = await order();
  if (now !== "delta,beta,alpha,gamma") {
    steady = false;
    seen = now;
    break;
  }
}
check("adding alpha again forty times keeps every account in its place", steady, seen);
let placed = true;
for (let i = 0; i < 40; i++) {
  await add("gamma", 2);
  const now = await order();
  if (now !== "delta,gamma,beta,alpha") {
    placed = false;
    seen = now;
    break;
  }
  await add("gamma", 4);
  if ((await order()) !== "delta,beta,alpha,gamma") {
    placed = false;
    seen = await order();
    break;
  }
}
check("moving gamma to place 2 and back forty times lands it there each time", placed, seen);

// The dashboard's edit of one account's place, to a later place: it lands there.
await updateProviderConnection(c, { priority: 4 });
check(
  "an edit that moves gamma down to place 4 makes it the last",
  (await order()) === "delta,beta,alpha,gamma",
  await order()
);

const first = await order();
let same = true;
for (let i = 0; i < 20; i++) same &&= (await order()) === first;
check("twenty reads give one order", same);

const priorities = (
  (await getProviderConnections({ provider: "openai" })) as Array<{
    priority: number;
  }>
).map((r) => r.priority);
check("places are renumbered 1..n", priorities.join(",") === "1,2,3,4", priorities.join(","));

// Rows left with equal priority and time (an old store, an import) come in id order.
const db = getDbInstance() as unknown as {
  prepare: (sql: string) => { run: (...args: unknown[]) => unknown };
};
db.prepare("UPDATE provider_connections SET priority = 7 WHERE provider = ?").run("openai");
invalidateDbCache("connections");
const tied = (await getProviderConnections({ provider: "openai" })) as Array<{ id: string }>;
const ids = tied.map((r) => r.id);
check(
  "equal priority and time: id order",
  ids.join(",") === [...ids].sort().join(","),
  tied.map((r) => names[r.id]).join(",")
);

globalThis.Date = RealDate;
write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
