// GET /api/quota/pools takes an optional limit and offset. A value that is not a whole number
// (offset=abc, limit=1.5, offset=2.5) went to SQLite as it was: SQLite refused it with
// "datatype mismatch" and the list answered 500. Such a value now reads as not given, as a
// limit=abc already did (the whole list) and as the pool log route does with its limit.
// Whole numbers give the same answer as before. In-process, no server, no network.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-pools-query.mts
process.env.JWT_SECRET ||= "fake-check-jwt-secret-" + "000000000000000000000000";
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { GET } = await import("../../src/app/api/quota/pools/route.ts");
const { createPool } = await import("../../src/lib/db/quotaPools.ts");
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");

for (const name of ["shop one", "shop two", "shop three"]) {
  createPool({ connectionId: `conn-${name.replace(" ", "-")}`, name });
}
const cookie = `auth_token=${await signDashboardSession()}`;
async function list(query: string) {
  const res = await GET(
    new Request(`http://localhost/api/quota/pools${query}`, {
      headers: { origin: "http://localhost", cookie },
    })
  );
  const text = await res.text();
  let names: string[] = [];
  let total = -1;
  try {
    const body = JSON.parse(text) as { pools?: Array<{ name: string }>; total?: number };
    names = (body.pools ?? []).map((p) => p.name);
    total = body.total ?? -1;
  } catch {}
  return { status: res.status, text, names, total };
}

const cases: Array<[string, string[]]> = [
  ["", ["shop one", "shop two", "shop three"]],
  ["?limit=2", ["shop one", "shop two"]],
  ["?limit=2&offset=1", ["shop two", "shop three"]],
  ["?limit=1e1", ["shop one", "shop two", "shop three"]],
  ["?limit=abc", ["shop one", "shop two", "shop three"]],
  ["?limit=2&offset=abc", ["shop one", "shop two"]],
  ["?limit=1.5", ["shop one", "shop two", "shop three"]],
  ["?limit=2&offset=2.5", ["shop one", "shop two"]],
  ["?limit=1e300", ["shop one", "shop two", "shop three"]],
];
for (const [query, want] of cases) {
  const r = await list(query);
  check(
    `${query || "no query"} answers 200 with ${want.length} pools`,
    r.status === 200 && JSON.stringify(r.names) === JSON.stringify(want) && r.total === 3,
    r.status === 200 ? `${JSON.stringify(r.names)} total ${r.total}` : `status ${r.status} ${r.text.slice(0, 100)}`
  );
}

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
