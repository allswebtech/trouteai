// The Runtime page (/dashboard/runtime) polls the connections every 5 s for its cooldown list. It
// shows only names, cooldown times and error texts, so the answer it takes must not carry an
// account's API key or tokens. The page's fetchAll callback is read from the file, compiled with
// esbuild and run against the real routes, in-process. No server.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-runtime-secrets.mts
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
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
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
const API_KEY = "sk-" + "made-up-runtime-key-0001";
const ACCESS = "tok-" + "made-up-access-0002";
const REFRESH = "tok-" + "made-up-refresh-0003";
const inAMinute = new Date(Date.now() + 60_000).toISOString();
await createProviderConnection({
  provider: "openai",
  authType: "apikey",
  name: "shop",
  apiKey: API_KEY,
  isActive: true,
  testStatus: "unavailable",
  rateLimitedUntil: inAMinute,
  lastError: "rate limited",
});
await createProviderConnection({
  provider: "claude",
  authType: "oauth",
  name: "alpha",
  email: "alpha@example.invalid",
  accessToken: ACCESS,
  refreshToken: REFRESH,
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  isActive: true,
});

// The page's fetchAll callback and the helpers above the component.
const PAGE = "src/app/(dashboard)/dashboard/runtime/RuntimePageClient.tsx";
const source = fs.readFileSync(PAGE, "utf8");
const lastImport = source.lastIndexOf("\nimport ");
const helpersStart = source.indexOf("\n", source.indexOf(";", lastImport)) + 1;
const componentAt = source.indexOf("export default function RuntimePageClient");
const fetchAllAt = source.indexOf("const fetchAll = useCallback(", componentAt);
const arrowStart = fetchAllAt + "const fetchAll = useCallback(".length;
const arrowEnd = source.indexOf("}, []);", arrowStart) + 1;
check(
  "the page's fetchAll callback is found",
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
const moduleFile = path.join(dataDir, "runtime-page-secrets.mjs");
fs.writeFileSync(moduleFile, code);
const { makeFetchAll } = await import(pathToFileURL(moduleFile).href);

// The page's fetch, answered by the real routes; every answer body the page reads is kept.
const bodies: Record<string, string> = {};
globalThis.fetch = (async (input: string) => {
  const url = String(input);
  let res: Response;
  if (url === "/api/monitoring/health") res = await healthGet();
  else if (url === "/api/providers/client") res = await clientRoute.GET();
  else if (url === "/api/providers")
    res = await providersRoute.GET(new Request(`http://localhost${url}`));
  else throw new Error(`unexpected fetch ${url}`);
  bodies[url] = await res.clone().text();
  return res;
}) as typeof fetch;

let connections: Array<Record<string, unknown>> = [];
const fetchAll = makeFetchAll({
  setFeed: () => {},
  setHealth: () => {},
  setConnections: (value: Array<Record<string, unknown>>) => {
    connections = value;
  },
  setLastUpdated: () => {},
  setLoading: () => {},
  prevSnapshotRef: { current: { health: null, conns: [] } },
  initialLoadRef: { current: true },
});
await fetchAll();

const connectionUrls = Object.keys(bodies).filter((u) => u.startsWith("/api/providers"));
const taken = connectionUrls.map((u) => bodies[u]).join("\n");
check(
  "the page reads the connections once per poll",
  connectionUrls.length === 1,
  connectionUrls.join(", ")
);
const leaked = [
  ["the API key", API_KEY],
  ["the access token", ACCESS],
  ["the refresh token", REFRESH],
].filter(([, value]) => taken.includes(value));
check(
  "the connections answer the page takes carries no API key and no token",
  leaked.length === 0,
  leaked.length
    ? `${connectionUrls[0]} sends ${leaked.map(([n]) => n).join(", ")}`
    : connectionUrls[0]
);
const cooling = connections.find((c) => c.name === "shop");
check(
  "the cooling account is still in the page's list, with its cooldown end and error",
  connections.length === 2 &&
    cooling?.rateLimitedUntil === inAMinute &&
    cooling?.lastError === "rate limited" &&
    cooling?.provider === "openai",
  JSON.stringify(cooling ? { name: cooling.name, until: cooling.rateLimitedUntil } : null)
);

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
