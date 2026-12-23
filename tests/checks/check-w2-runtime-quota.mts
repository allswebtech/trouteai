// The Runtime page (/dashboard/runtime), "Quota monitors": an account whose limit is nearly used up
// (80 % or more) is listed under WARNING, and the feed says so. The quota monitor gives such an
// account the status "warning". The page's fetchAll callback and its quota panel are read from the
// file, compiled with esbuild and run against the real health route, in-process. No server.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-runtime-quota.mts
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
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
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The health route gives its full view (lockouts, quota, secrets) only to a signed-in caller, even
// with sign-in off: its requests carry a dashboard session made with a throwaway secret.
process.env.JWT_SECRET = "made-up-" + crypto.randomUUID();
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const { registerMonitorFetcher, startQuotaMonitor, stopQuotaMonitor } =
  await import("../../open-sse/services/quotaMonitor.ts");
const healthRoute = await import("../../src/app/api/monitoring/health/route.ts");
const providersRoute = await import("../../src/app/api/providers/route.ts");
const clientRoute = await import("../../src/app/api/providers/client/route.ts");
await updateSettings({ requireLogin: false });
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");
const healthCookie = `auth_token=${await signDashboardSession()}`;
const healthGet = () =>
  healthRoute.GET(
    new Request("http://localhost/api/monitoring/health", { headers: { cookie: healthCookie } })
  );

// The page's code: the helpers above the component and its fetchAll callback (plain TypeScript),
// and the quota panel inside the component (TSX).
const PAGE = "src/app/(dashboard)/dashboard/runtime/RuntimePageClient.tsx";
const source = fs.readFileSync(PAGE, "utf8");
const lastImport = source.lastIndexOf("\nimport ");
const helpersStart = source.indexOf("\n", source.indexOf(";", lastImport)) + 1;
const componentAt = source.indexOf("export default function RuntimePageClient");
const fetchAllAt = source.indexOf("const fetchAll = useCallback(", componentAt);
const arrowStart = fetchAllAt + "const fetchAll = useCallback(".length;
const arrowEnd = source.indexOf("}, []);", arrowStart) + 1;
const monitorsAt = source.indexOf("const monitors = health?.quotaMonitor?.monitors ?? [];");
const panelStart = source.lastIndexOf("{(() => {", monitorsAt);
const panelEnd = source.indexOf("})()}", monitorsAt) + "})()}".length;
check(
  "the page's fetchAll callback and its quota panel are found",
  helpersStart > 0 &&
    componentAt > helpersStart &&
    fetchAllAt > componentAt &&
    arrowEnd > arrowStart &&
    panelStart > componentAt &&
    panelEnd > monitorsAt
);
const loadModule = async (name: string, text: string, loader: "ts" | "tsx") => {
  const { code } = transformSync(text, {
    loader,
    format: "esm",
    jsx: "transform",
    jsxFactory: "h",
    jsxFragment: "Fragment",
  });
  const file = path.join(dataDir, name);
  fs.writeFileSync(file, code);
  return import(pathToFileURL(file).href);
};
const { makeFetchAll } = await loadModule(
  "runtime-quota-fetch.mjs",
  `${source.slice(helpersStart, componentAt)}
export function makeFetchAll(env) {
  const { setFeed, setHealth, setConnections, setLastUpdated, setLoading, prevSnapshotRef, initialLoadRef } = env;
  return ${source.slice(arrowStart, arrowEnd)};
}`,
  "ts"
);
const { renderQuotaPanel } = await loadModule(
  "runtime-quota-panel.mjs",
  `export function renderQuotaPanel(h, Fragment, health, t, QuotaGroup, Icon, nodeMap) {
  return <>${source.slice(panelStart, panelEnd)}</>;
}`,
  "tsx"
);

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
await fetchAll();

// A monitored account at 85 % of its limit. Its first poll would come after a minute; here it comes
// at once.
registerMonitorFetcher("alpha-cloud", async () => ({ used: 85, total: 100, percentUsed: 0.85 }));
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = ((fn: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) =>
  realSetTimeout(fn, ms === 60_000 ? 5 : ms, ...rest)) as typeof setTimeout;
startQuotaMonitor("session-1", "alpha-cloud", "alpha", {
  providerSpecificData: { quotaMonitorEnabled: true },
});
globalThis.setTimeout = realSetTimeout;
await wait(200);

// The health route keeps its answer for 30 seconds and then rebuilds it in the background. The
// check drops that cache before the poll, so the poll sees the monitor's state as it is now.
healthRoute.__test_resetMonitoringHealthPayloadCache();
await fetchAll();
const monitors = health?.quotaMonitor?.monitors ?? [];
check(
  "the health route sends the account, with the status the monitor gave it",
  monitors.length === 1 && monitors[0].accountId === "alpha" && monitors[0].status === "warning",
  JSON.stringify(monitors.map((m: any) => ({ accountId: m.accountId, status: m.status })))
);

const alerts = feed.filter((e) => e.kind === "quota-alert");
check(
  "the feed says the account is nearly at its limit",
  alerts.length === 1 && String(alerts[0].title).includes("alpha"),
  feed.map((e) => `${e.kind}: ${e.title}`).join("; ") || "no event"
);
// The monitor sends the used share (0.85) as lastQuotaPercent; the page shows what is left.
check(
  "the feed tells how much of the limit is left",
  alerts.length === 1 && String(alerts[0].detail).includes("15% left"),
  alerts.map((e) => JSON.stringify(e.detail)).join("; ") || "no event"
);
check(
  "the panel rows get the share left, 15 %",
  Math.round(Number(monitors[0]?.remainingPercent)) === 15,
  String(monitors[0]?.remainingPercent)
);

const QuotaGroup = ({ label, items }: { label: string; items: Array<{ accountId?: string }> }) =>
  createElement("section", null, `${label}: ${items.map((m) => m.accountId).join(",")}`);
const t = (key: string) => key;
// The page's icon component: its name only, so the panel's text stays readable. The page's map
// of compatible-provider nodes is empty here (no such node).
const Icon = ({ name }: { name: string }) => createElement("i", null, name);
const html = renderToStaticMarkup(
  createElement(() =>
    renderQuotaPanel(createElement, Fragment, health, t, QuotaGroup, Icon, new Map())
  )
);
check(
  "the quota panel lists the account under WARNING",
  html.includes("statusAlerting: alpha") && !html.includes("allQuotasHealthy"),
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
);

stopQuotaMonitor("session-1");
write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
