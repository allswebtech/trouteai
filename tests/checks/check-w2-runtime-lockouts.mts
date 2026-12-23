// The Runtime page (/dashboard/runtime), layer 3 "model lockouts" and the live feed: each lockout
// is named by its model, and a lockout that ends while another one starts gives two feed events.
// GET /api/monitoring/health sends the lockouts as a list. The page's own code is read from the
// file (the helpers above the component and its fetchAll callback), compiled with esbuild and run
// against the real health and connections routes, in-process. No server.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-runtime-lockouts.mts
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { transformSync } from "esbuild";

const dataDir = process.env.DATA_DIR;
if (!dataDir) throw new Error("DATA_DIR must be set");

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// The health route gives its full view (lockouts, quota, secrets) only to a signed-in caller, even
// with sign-in off: its requests carry a dashboard session made with a throwaway secret.
process.env.JWT_SECRET = "made-up-" + crypto.randomUUID();
const { lockModel, clearModelLocksForConnection } =
  await import("../../open-sse/services/accountFallback.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const healthRoute = await import("../../src/app/api/monitoring/health/route.ts");
const clientRoute = await import("../../src/app/api/providers/client/route.ts");
const providersRoute = await import("../../src/app/api/providers/route.ts");
await updateSettings({ requireLogin: false });
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");
const healthCookie = `auth_token=${await signDashboardSession()}`;
const healthGet = () =>
  healthRoute.GET(
    new Request("http://localhost/api/monitoring/health", { headers: { cookie: healthCookie } })
  );

// The page's code: everything above the component, and the fetchAll callback inside it.
const PAGE = "src/app/(dashboard)/dashboard/runtime/RuntimePageClient.tsx";
const source = fs.readFileSync(PAGE, "utf8");
const lastImport = source.lastIndexOf("\nimport ");
const helpersStart = source.indexOf("\n", source.indexOf(";", lastImport)) + 1;
const componentAt = source.indexOf("export default function RuntimePageClient");
const fetchAllAt = source.indexOf("const fetchAll = useCallback(", componentAt);
const arrowStart = fetchAllAt + "const fetchAll = useCallback(".length;
const arrowEnd = source.indexOf("}, []);", arrowStart) + 1;
check(
  "the page's helpers and its fetchAll callback are found",
  helpersStart > 0 &&
    componentAt > helpersStart &&
    fetchAllAt > componentAt &&
    arrowEnd > arrowStart
);
const moduleText = `${source.slice(helpersStart, componentAt)}
export function makeFetchAll(env) {
  const { setFeed, setHealth, setConnections, setLastUpdated, setLoading, prevSnapshotRef, initialLoadRef } = env;
  return ${source.slice(arrowStart, arrowEnd)};
}`;
const { code } = transformSync(moduleText, { loader: "ts", format: "esm" });
const moduleFile = path.join(dataDir, "runtime-page-code.mjs");
fs.writeFileSync(moduleFile, code);
const { makeFetchAll } = await import(pathToFileURL(moduleFile).href);

// The page's fetch, answered by the real routes.
globalThis.fetch = (async (input: string) => {
  if (input === "/api/monitoring/health") return healthGet();
  if (input === "/api/providers/client") return clientRoute.GET();
  if (input === "/api/providers")
    return providersRoute.GET(new Request(`http://localhost${input}`));
  throw new Error(`unexpected fetch ${input}`);
}) as typeof fetch;

// The page's state, held here.
let health: any = null;
let feed: any[] = [];
const fetchAll = makeFetchAll({
  setFeed: (next: any) => {
    feed = typeof next === "function" ? next(feed) : next;
  },
  setHealth: (value: any) => {
    health = value;
  },
  setConnections: () => {},
  setLastUpdated: () => {},
  setLoading: () => {},
  prevSnapshotRef: { current: { health: null, conns: [] } },
  initialLoadRef: { current: true },
});
// The health route keeps its answer for 30 seconds and then rebuilds it in the background. The
// check drops that cache before each poll, so the poll sees the state as it is now.
const nextPoll = async () => {
  healthRoute.__test_resetMonitoringHealthPayloadCache();
  await fetchAll();
};
// Layer 3 lists Object.entries(health.lockouts): the key is the name shown on each row.
const shownNames = () => Object.entries(health?.lockouts ?? {}).map(([name]) => name);
check(
  "layer 3 lists the entries of health.lockouts by their key",
  source.includes("Object.entries(health?.lockouts ?? {})") && source.includes("{key}")
);

await fetchAll();
check("first poll: no lockout, no feed event", shownNames().length === 0 && feed.length === 0);

lockModel("openai", "conn-a", "gpt-4o", "rate_limit_exceeded", 120_000);
await nextPoll();
const raw = await (await healthGet()).json();
check(
  "the health route sends one lockout, as a list entry",
  Array.isArray(raw.lockouts) && raw.lockouts.length === 1 && raw.lockouts[0].model === "gpt-4o",
  JSON.stringify(raw.lockouts).slice(0, 120)
);
check(
  "layer 3 names the locked model",
  shownNames().length === 1 && shownNames()[0].includes("gpt-4o"),
  shownNames().join(", ")
);
const added = feed.filter((e) => e.kind === "lockout-added");
check(
  "the feed says which model was locked",
  added.length === 1 && String(added[0].title).includes("gpt-4o"),
  feed.map((e) => e.title).join("; ")
);

// One lockout ends and another one starts before the next poll.
clearModelLocksForConnection("conn-a");
lockModel("openai", "conn-b", "gpt-4.1", "rate_limit_exceeded", 120_000);
feed = [];
await nextPoll();
check(
  "after the swap, layer 3 names the new model",
  shownNames().length === 1 && shownNames()[0].includes("gpt-4.1"),
  shownNames().join(", ")
);
const cleared = feed.filter((e) => e.kind === "lockout-cleared");
const addedNow = feed.filter((e) => e.kind === "lockout-added");
check(
  "the feed tells the old lockout ended and the new one started",
  cleared.length === 1 &&
    String(cleared[0].title).includes("gpt-4o") &&
    addedNow.length === 1 &&
    String(addedNow[0].title).includes("gpt-4.1"),
  feed.map((e) => `${e.kind}: ${e.title}`).join("; ") || "no event"
);

clearModelLocksForConnection("conn-b");
write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
