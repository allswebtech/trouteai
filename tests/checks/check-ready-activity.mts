// The ready answer says how busy the server is: `inFlight` (client work open now: signed-in client
// requests and Responses sockets) and `idleMs` (how long none has been open), read from the
// process-wide client-work counter the HTTP server keeps (globalThis.__trouteaiClientWork; what
// counts is check-client-work.mts and check-quiet-built.mts). Counts only, no sign-in; without a
// counter (an in-process script) both fields are left out. In-process, no network. Run from the
// repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-ready-activity.mts
import { GET as readyGet } from "../../src/app/api/health/ready/route.ts";
import { computeReadiness, readActivity } from "../../src/lib/health/readiness.ts";
import { createProviderConnection } from "../../src/lib/db/providers.ts";
import { markServerReady, markServerStarting } from "../../src/lib/serverLifecycle.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const g = globalThis as { __trouteaiClientWork?: { inFlight: unknown; lastRequestAt: unknown } };
const ask = async () => {
  const res = await readyGet(new Request("http://localhost/api/health/ready"));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

// readActivity, pure (no counter in this process until a step below sets one)
delete g.__trouteaiClientWork;
const now = 1_800_000_000_000;
check("no counter: null", readActivity(undefined, now) === null && readActivity(null, now) === null);
let a = readActivity({ inFlight: 0, lastRequestAt: now - 25_000 }, now);
check("idle 25 s: inFlight 0, idleMs 25000", a?.inFlight === 0 && a?.idleMs === 25_000, JSON.stringify(a));
a = readActivity({ inFlight: 2, lastRequestAt: now - 25_000 }, now);
check("a request open: idleMs 0", a?.inFlight === 2 && a?.idleMs === 0, JSON.stringify(a));
a = readActivity({ inFlight: 0, lastRequestAt: 0 }, now);
const sinceStart = process.uptime() * 1000;
check(
  "no request since start: idle since the process started",
  a?.inFlight === 0 && Math.abs((a?.idleMs ?? -1) - sinceStart) < 5_000,
  JSON.stringify(a)
);
a = readActivity({ inFlight: -1, lastRequestAt: now - 10 }, now);
check("a count below zero reads as 0", a?.inFlight === 0 && a?.idleMs === 10, JSON.stringify(a));
a = readActivity({ inFlight: 0, lastRequestAt: now + 60_000 }, now);
check("a last request in the future: idleMs 0, never negative", a?.idleMs === 0, JSON.stringify(a));
a = readActivity({ inFlight: 1.7, lastRequestAt: now }, now);
check("counts are whole numbers", a?.inFlight === 1 && Number.isInteger(a?.idleMs), JSON.stringify(a));
check("a malformed counter: null", readActivity({ inFlight: "x", lastRequestAt: now }, now) === null);
check("a counter with no time: idle since start", readActivity({ inFlight: 0 }, now)?.inFlight === 0);
a = readActivity({ inFlight: 1e9, lastRequestAt: now - 3e12 }, now);
check("huge values stay finite", a?.inFlight === 1e9 && a?.idleMs === 0, JSON.stringify(a));

// computeReadiness carries the counts on every answer, ready or not
const base = { phase: "ready" as const, databaseAlive: true, now };
let r = computeReadiness({ ...base, connections: [{}], activity: { inFlight: 3, idleMs: 0 } });
check("ready answer has the counts", r.ready && r.inFlight === 3 && r.idleMs === 0, JSON.stringify(r));
r = computeReadiness({ ...base, phase: "stopping", connections: [], activity: { inFlight: 1, idleMs: 0 } });
check("a not-ready answer has them too", !r.ready && r.reason === "stopping" && r.inFlight === 1, JSON.stringify(r));
r = computeReadiness({ ...base, connections: [{}], activity: null });
check("activity null: fields left out", !("inFlight" in r) && !("idleMs" in r), JSON.stringify(r));
delete g.__trouteaiClientWork;
r = computeReadiness({ ...base, connections: [{}] });
check("no counter in the process: fields left out", !("inFlight" in r) && !("idleMs" in r), JSON.stringify(r));
g.__trouteaiClientWork = { inFlight: 1, lastRequestAt: now - 5 };
r = computeReadiness({ ...base, connections: [{}] });
check("reads the process-wide counter by default", r.inFlight === 1 && r.idleMs === 0, JSON.stringify(r));

// the route, no sign-in
delete g.__trouteaiClientWork;
markServerStarting();
let res = await ask();
check("route without a counter: no fields", res.status === 503 && !("inFlight" in res.body), JSON.stringify(res.body));
g.__trouteaiClientWork = { inFlight: 1, lastRequestAt: Date.now() };
res = await ask();
check("while starting the counts still come", res.status === 503 && res.body.inFlight === 1, JSON.stringify(res.body));
markServerReady();
await createProviderConnection({ provider: "anthropic", authType: "apikey", name: "alpha", apiKey: "sk-ant-api03-fake-activity-0000", isActive: true });
res = await ask();
check("a request running: inFlight 1, idleMs 0", res.status === 200 && res.body.inFlight === 1 && res.body.idleMs === 0, JSON.stringify(res.body));
g.__trouteaiClientWork = { inFlight: 0, lastRequestAt: Date.now() - 20_000 };
res = await ask();
check(
  "the request ended 20 s ago: inFlight 0, idleMs at least 20000",
  res.status === 200 && res.body.inFlight === 0 && Number(res.body.idleMs) >= 20_000,
  JSON.stringify(res.body)
);
const keys = Object.keys(res.body).sort().join(",");
check("only counts and the plain reason come out", keys === "idleMs,inFlight,ready,reason,usableAccounts", keys);
check("nothing of the account is shown", !JSON.stringify(res.body).includes("alpha") && !JSON.stringify(res.body).includes("sk-ant"));

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
