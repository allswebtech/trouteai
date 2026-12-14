// The Connections table of the Resilience page showed "Healthy" for every connection: a switched-off
// one too (next to "Disabled"), and one nothing had ever measured. The route now answers
// "disabled" for a switched-off connection and "unknown" for one with no test, no request and no
// breaker of its provider, and keeps the measured states; the table shows Disabled alone, and
// Unknown (never a raw value or Healthy) for anything it does not know. Through the route's own
// GET on a throwaway database. Fake data only; no network.
//   sh tests/checks/run.sh check-resilience-connection-status.mts
import fs from "node:fs";

for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const print = (line: string) => process.stdout.write(line + "\n");
const { GET } = await import("../../src/app/api/resilience/connections/route.ts");
const { createProviderConnection, updateProviderConnection } =
  await import("../../src/lib/db/providers.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  print(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const mk = async (name: string, isActive: boolean, extra: Record<string, unknown> = {}) => {
  const c = (await createProviderConnection({
    provider: "openrouter",
    authType: "apikey",
    name,
    apiKey: `sk-fake-${name}`,
    isActive,
  } as never)) as { id: string };
  if (Object.keys(extra).length) await updateProviderConnection(c.id, extra as never);
  return c.id;
};
const ids = {
  off: await mk("switched-off", false, { testStatus: "active" }),
  offBanned: await mk("switched-off-banned", false, { testStatus: "banned" }),
  never: await mk("never-measured", true),
  tested: await mk("tested-ok", true, { testStatus: "active" }),
  used: await mk("used", true, { lastUsedAt: new Date().toISOString() }),
  banned: await mk("banned", true, { testStatus: "banned" }),
  cooling: await mk("cooling", true, {
    testStatus: "active",
    rateLimitedUntil: new Date(Date.now() + 600_000).toISOString(),
  }),
};

const res = await GET(
  new Request("http://localhost/api/resilience/connections?windowMs=3600000") as never
);
const body = (await res.json()) as {
  connections: Array<{ id: string; connectionStatus: string | null }>;
};
const status = (id: string) => body.connections.find((c) => c.id === id)?.connectionStatus;
check(
  "the route answers",
  res.status === 200 && body.connections.length >= 7,
  `${res.status}, ${body.connections?.length} rows`
);
check(
  "a switched-off connection is disabled, not healthy",
  status(ids.off) === "disabled",
  String(status(ids.off))
);
check(
  "a switched-off banned connection is disabled too",
  status(ids.offBanned) === "disabled",
  String(status(ids.offBanned))
);
check(
  "an active connection nothing has measured is unknown",
  status(ids.never) === "unknown",
  String(status(ids.never))
);
check(
  "an active connection whose test passed is healthy",
  status(ids.tested) === "healthy",
  String(status(ids.tested))
);
check(
  "an active connection that served a request is healthy",
  status(ids.used) === "healthy",
  String(status(ids.used))
);
check(
  "a banned connection stays terminal",
  status(ids.banned) === "terminal",
  String(status(ids.banned))
);
check(
  "a connection in cooldown stays cooling down",
  status(ids.cooling) === "cooling_down",
  String(status(ids.cooling))
);

// The table: Disabled alone, and Unknown for anything else it does not know.
const table = fs.readFileSync(
  "src/app/(dashboard)/dashboard/resilience/connections/components/ConnectionsTable.tsx",
  "utf8"
);
const defaultBranch = table.slice(table.indexOf("default:", table.indexOf('case "healthy":')));
check(
  "the table shows Disabled for a switched-off connection, without the availability line",
  /case "disabled":\s*(\/\/[^\n]*\n\s*)?return \(\s*<Badge[^>]*>\s*\{t\("table\.disabled"\)\}/.test(
    table
  )
);
check(
  "the table shows Unknown, not the raw value, for an unknown or missing status",
  /^default:[\s\S]{0,200}t\("table\.unknown"\)/.test(defaultBranch) &&
    !/^default:[\s\S]{0,200}\{r\.connectionStatus\}/.test(defaultBranch)
);
const en = JSON.parse(fs.readFileSync("src/i18n/messages/en.json", "utf8"));
check("the Disabled label exists", en?.resilienceConnections?.table?.disabled === "Disabled");

process.exit(failed > 0 ? 1 : 0);
