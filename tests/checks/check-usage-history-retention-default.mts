// Usage history retention: the dashboard and the code say 30 days, but the settings seed wrote
// 365, so every install kept a year of per-request rows and its database kept growing. A fresh
// install now reads 30, an install that still holds the untouched seed moves to 30 when it
// updates, and a value the owner chose is kept. In-process, a throwaway data folder, no server.
//   sh tests/checks/run.sh check-usage-history-retention-default.mts
import { getDbInstance } from "../../src/lib/db/core.ts";
import { runMigrations } from "../../src/lib/db/migrationRunner.ts";
import { getDatabaseSettings } from "../../src/lib/db/databaseSettings.ts";

for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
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
};
const db = getDbInstance() as unknown as Db;
const VERSION = "20261217141516";
const stored = () =>
  (
    db
      .prepare(
        "SELECT value FROM key_value WHERE namespace = 'databaseSettings' AND key = 'usageHistory'"
      )
      .get() as { value?: string } | undefined
  )?.value;
const setStored = (value: string) =>
  db
    .prepare(
      "UPDATE key_value SET value = ? WHERE namespace = 'databaseSettings' AND key = 'usageHistory'"
    )
    .run(value);
// An install from before this version: the seed is there, this migration is not in the ledger.
const asBeforeUpdate = (value: string) => {
  setStored(value);
  db.prepare("DELETE FROM _trouteai_migrations WHERE version = ?").run(VERSION);
};

check("a fresh install stores 30 days", stored() === "30", String(stored()));
check(
  "a fresh install's cleanup reads 30 days",
  getDatabaseSettings().retention.usageHistory === 30,
  String(getDatabaseSettings().retention.usageHistory)
);

asBeforeUpdate("365");
const applied = runMigrations(db as never);
check("an update applies the one migration", applied === 1, String(applied));
check("the untouched 365-day seed moves to 30", stored() === "30", String(stored()));

for (const chosen of ["90", "7", "3650"]) {
  asBeforeUpdate(chosen);
  runMigrations(db as never);
  check(`a chosen ${chosen} days is kept`, stored() === chosen, String(stored()));
}

check("a second run applies nothing", runMigrations(db as never) === 0);

if (failed) process.exit(1);
