// A proxy pool hands out only proxies that are not marked dead, and a pool whose every proxy is
// dead blocks instead of falling through to a direct connection. Made-up proxies, in-process,
// no server, no network.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-proxy-alive.mts
import { getDbInstance } from "../../src/lib/db/core.ts";
import { hasBlockingProxyAssignmentForProvider } from "../../src/lib/db/proxies/guards.ts";
import { resolveProxyForScopeFromRegistry } from "../../src/lib/db/proxies/rotation.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const db = getDbInstance() as unknown as {
  prepare: (sql: string) => { run: (...a: unknown[]) => unknown };
};
db.prepare(
  "INSERT INTO proxy_registry (id, name, type, host, port, status) VALUES (?, ?, ?, ?, ?, ?)"
).run("zz-proxy-1", "alpha", "http", "198.51.100.9", 3128, "active");
db.prepare(
  "INSERT INTO proxy_assignments (proxy_id, scope, scope_id, position) VALUES (?, 'global', '__global__', 0)"
).run("zz-proxy-1");
const setStatus = (status: string) =>
  db.prepare("UPDATE proxy_registry SET status = ? WHERE id = ?").run(status, "zz-proxy-1");
const host = async () => {
  const resolved = (await resolveProxyForScopeFromRegistry("global")) as {
    proxy?: { host?: unknown };
  } | null;
  return resolved?.proxy?.host ?? null;
};

check("an active proxy is handed out", (await host()) === "198.51.100.9");
check("and does not block", hasBlockingProxyAssignmentForProvider("shop") === false);

setStatus("dead");
check("a dead proxy is not handed out", (await host()) === null);
check("and a pool of only dead proxies blocks", hasBlockingProxyAssignmentForProvider("shop"));

setStatus("Inactive");
check("the dead states are read without regard to case", (await host()) === null);

setStatus("slow");
check("a proxy with a status not known as dead counts as alive", (await host()) === "198.51.100.9");
check("and does not block either", hasBlockingProxyAssignmentForProvider("shop") === false);

process.exit(failed ? 1 : 0);
