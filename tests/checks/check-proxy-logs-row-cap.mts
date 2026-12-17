// The proxy log keeps at most PROXY_LOGS_TABLE_MAX_ROWS rows (100,000 by default), but the cap
// was applied only when the gateway started, so one that ran for days kept every proxy row of
// those days (213,874 after 2.5 days on one install). The six-hourly cleanup now applies it too:
// the newest rows stay, the older ones go, rows inside the retention days are not otherwise
// touched. In-process, a throwaway data folder, no server, no network.
//   sh tests/checks/run.sh check-proxy-logs-row-cap.mts
process.env.PROXY_LOGS_TABLE_MAX_ROWS = "100";
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
const { getDbInstance } = await import("../../src/lib/db/core.ts");
const { cleanupProxyLogs } = await import("../../src/lib/db/cleanup.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

type Db = {
  prepare: (sql: string) => {
    get: (...a: unknown[]) => unknown;
    run: (...a: unknown[]) => unknown;
  };
  exec: (sql: string) => void;
};
const db = getDbInstance() as unknown as Db;
const insert = db.prepare(
  "INSERT INTO proxy_logs (id, timestamp, status, level, provider) VALUES (?, ?, 'success', 'direct', 'kiro')"
);
// 250 rows over the last 250 minutes: all inside the retention days.
const now = Date.now();
for (let i = 0; i < 250; i++) {
  insert.run(`row-${i}`, new Date(now - (250 - i) * 60_000).toISOString());
}
const count = () => (db.prepare("SELECT COUNT(*) AS n FROM proxy_logs").get() as { n: number }).n;
const oldest = () =>
  (db.prepare("SELECT MIN(timestamp) AS t FROM proxy_logs").get() as { t: string }).t;
const newestBefore = (
  db.prepare("SELECT MAX(timestamp) AS t FROM proxy_logs").get() as { t: string }
).t;

check("250 recent rows to start with", count() === 250, String(count()));
const result = await cleanupProxyLogs();
check("the cleanup keeps the cap of 100 rows", count() === 100, `${count()} rows`);
check(
  "it reports 150 removed, no error",
  result.deleted === 150 && result.errors === 0,
  JSON.stringify(result)
);
check(
  "the newest 100 stay",
  oldest() === new Date(now - 100 * 60_000).toISOString() &&
    (db.prepare("SELECT MAX(timestamp) AS t FROM proxy_logs").get() as { t: string }).t ===
      newestBefore,
  oldest()
);
const again = await cleanupProxyLogs();
check(
  "a second pass removes nothing",
  again.deleted === 0 && count() === 100,
  JSON.stringify(again)
);

if (failed) process.exit(1);
