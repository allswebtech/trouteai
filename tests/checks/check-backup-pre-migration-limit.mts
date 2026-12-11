// Before a migration the gateway copies the whole database into db_backups (a 760 MB database
// left a 721 MB copy). Those copies were held only by the count limit of every backup (20 by
// default) and an age limit that is off by default, so each upgrade added one more whole copy.
// Now the prune that runs after start, every 6 hours and after each backup keeps the newest two
// copies made before a migration (a copy an upgrade reuses counts from that use, at the default
// settings too); other backups, a leased copy and the one a migration would
// reuse are left alone, and the count limit still applies. The backup list on Settings > Storage
// says how much room the backups take in all.
// Files in a temporary folder only. Run from the repository root:
//   sh tests/checks/run.sh check-backup-pre-migration-limit.mts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { pruneBackupDirectory, MAX_PRE_MIGRATION_BACKUPS, MAX_DB_BACKUPS } =
  await import("../../src/lib/db/backupRetention.ts");

const sha = (n: number) => n.toString(16).padStart(64, "0");
const pre = (n: number) => `db_state-${sha(n)}_pre-migration.sqlite`;
const DAY = 24 * 60 * 60 * 1000;
const now = Date.now();

function folder(files: Array<[string, number]>, portable: Array<[string, number]> = []) {
  const dir = fs.mkdtempSync(path.join(process.env.DATA_DIR || os.tmpdir(), "backups-"));
  for (const [name, ageDays] of files) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, "x".repeat(4096));
    const at = new Date(now - ageDays * DAY);
    fs.utimesSync(file, at, at);
  }
  for (const [id, ageDays] of portable) {
    const sub = path.join(dir, `${id}.snapshot`);
    fs.mkdirSync(sub);
    const file = path.join(sub, "snapshot.sqlite");
    fs.writeFileSync(file, "x".repeat(4096));
    const at = new Date(now - ageDays * DAY);
    fs.utimesSync(file, at, at);
  }
  return dir;
}
const left = (dir: string) => fs.readdirSync(dir).sort();

check("two copies made before a migration are kept", MAX_PRE_MIGRATION_BACKUPS === 2);

// Five upgrades (one copy each), three other backups, a key file beside the oldest copy.
{
  const dir = folder(
    [
      [pre(1), 50],
      [`${pre(1)}-key`, 50],
      [pre(2), 40],
      [pre(3), 30],
      [pre(4), 20],
      [pre(5), 10],
      ["db_2026-12-01T00-00-00-000Z_manual.sqlite", 45],
      ["db_2026-12-02T00-00-00-000Z_pre-write.sqlite", 35],
      ["db_2026-12-03T00-00-00-000Z_manual.sqlite", 5],
    ],
    [[pre(6), 60]]
  );
  const result = pruneBackupDirectory({ backupDir: dir, maxFiles: MAX_DB_BACKUPS, retentionDays: 0 });
  const names = left(dir);
  check(
    "only the newest two copies made before a migration stay",
    names.includes(pre(5)) &&
      names.includes(pre(4)) &&
      ![pre(1), pre(2), pre(3), `${pre(6)}.snapshot`].some((n) => names.includes(n)),
    names.join(", ")
  );
  check("the key file of a removed copy goes with it", !names.includes(`${pre(1)}-key`));
  check(
    "other backups are not touched by it",
    names.includes("db_2026-12-01T00-00-00-000Z_manual.sqlite") &&
      names.includes("db_2026-12-02T00-00-00-000Z_pre-write.sqlite") &&
      names.includes("db_2026-12-03T00-00-00-000Z_manual.sqlite")
  );
  check("four copies are counted as removed", result.deletedBackupFamilies === 4, JSON.stringify(result));
  const again = pruneBackupDirectory({ backupDir: dir, maxFiles: MAX_DB_BACKUPS, retentionDays: 0 });
  check("a second pass removes nothing", again.deletedBackupFamilies === 0, JSON.stringify(again));
}

// The copy a migration would reuse stays, as for the age limit.
{
  const dir = folder([
    [pre(1), 30],
    [pre(2), 20],
    [pre(3), 10],
  ]);
  pruneBackupDirectory({
    backupDir: dir,
    maxFiles: MAX_DB_BACKUPS,
    retentionDays: 0,
    exemptBases: new Set([pre(1)]),
  });
  check("the copy a migration would reuse is kept", left(dir).includes(pre(1)), left(dir).join(", "));
}

// A copy a migration reuses is the way back from that upgrade, so it counts as the newest. At the
// default settings (age limit off) the scheduled prune got no exemption for it, and it kept the
// date it was first made, so two later copies outranked it and it was deleted 30 s after the
// upgrade it had just covered (a restore from an older copy, then the upgrade again). This goes
// through the real copy, the real reuse and the scheduled prune with the stored settings.
{
  const { createPreMigrationBackup } =
    await import("../../src/lib/db/migrationRunner/preMigrationBackup.ts");
  const { pruneDbBackupsOutsideMigrationWindow } =
    await import("../../src/lib/db/cleanup/backupPrune.ts");
  const { tryOpenSync } = await import("../../src/lib/db/adapters/driverFactory.ts");
  const { resolveDbBackupRetention } = await import("../../src/lib/db/backupRetention.ts");
  const { getDbInstance } = await import("../../src/lib/db/core.ts");

  const home = fs.mkdtempSync(path.join(process.env.DATA_DIR || os.tmpdir(), "upgrade-"));
  const backupDir = path.join(home, "db_backups");
  const db = tryOpenSync(path.join(home, "storage.sqlite"), {});
  if (!db) throw new Error("no SQLite driver for the check");
  db.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('the state before the upgrade');");
  const first = createPreMigrationBackup(db);
  const monthAgo = new Date(now - 30 * DAY);
  if (first) fs.utimesSync(first.path, monthAgo, monthAgo);
  // Two later upgrades of other states left their copies.
  for (const [n, ageDays] of [
    [7, 20],
    [8, 10],
  ] as const) {
    const file = path.join(backupDir, pre(n));
    fs.writeFileSync(file, "x".repeat(4096));
    const at = new Date(now - ageDays * DAY);
    fs.utimesSync(file, at, at);
  }
  // The same state is migrated again: the first copy is reused, nothing new is written.
  const again = createPreMigrationBackup(db);
  db.close();
  check(
    "the second upgrade of the same state reuses the first copy",
    Boolean(first) && again?.path === first?.path,
    `${first?.path} / ${again?.path}`
  );
  const settings = resolveDbBackupRetention(getDbInstance());
  check(
    "the stored settings are the defaults (age limit off)",
    settings.retentionDays === 0 && settings.maxFiles === MAX_DB_BACKUPS,
    JSON.stringify(settings)
  );
  pruneDbBackupsOutsideMigrationWindow({ backupDir });
  const names = left(backupDir);
  check(
    "the scheduled prune keeps the copy the last upgrade reused",
    Boolean(first) && fs.existsSync(String(first?.path)),
    names.join(", ")
  );
  check(
    "it keeps two copies made before a migration in all, the older other copy goes",
    names.filter((n) => /_pre-migration\.sqlite$/.test(n)).length === 2 &&
      names.includes(pre(8)) &&
      !names.includes(pre(7)),
    names.join(", ")
  );
}

// The count limit still applies over everything.
{
  const dir = folder([
    [pre(1), 20],
    [pre(2), 10],
    ["db_2026-12-03T00-00-00-000Z_manual.sqlite", 5],
  ]);
  pruneBackupDirectory({ backupDir: dir, maxFiles: 1, retentionDays: 0 });
  check(
    "with one backup to keep, only the newest of all stays",
    left(dir).join(",") === "db_2026-12-03T00-00-00-000Z_manual.sqlite",
    left(dir).join(", ")
  );
}

// No copies made before a migration, or only two: nothing goes.
{
  const dir = folder([
    [pre(1), 20],
    [pre(2), 10],
  ]);
  const result = pruneBackupDirectory({ backupDir: dir, maxFiles: MAX_DB_BACKUPS, retentionDays: 0 });
  check("two copies alone are both kept", result.deletedBackupFamilies === 0, left(dir).join(", "));
  const empty = folder([]);
  check(
    "an empty folder is left as it is",
    pruneBackupDirectory({ backupDir: empty, maxFiles: MAX_DB_BACKUPS, retentionDays: 0 })
      .deletedBackupFamilies === 0
  );
}

// The backup list says how much room the backups take.
{
  const src = fs.readFileSync(
    "src/app/(dashboard)/dashboard/settings/components/SystemStorageTab.tsx",
    "utf8"
  );
  const en = JSON.parse(fs.readFileSync("src/i18n/messages/en.json", "utf8"));
  check(
    "the backup list header sums the sizes of the backups",
    /t\("backupsAvailable", \{\s*count: backups\.length,\s*size: formatBytes\(\s*backups\.reduce\(/.test(src)
  );
  check(
    "its text names the total",
    en.settings?.backupsAvailable === "{count} backup(s) available, {size} in all",
    String(en.settings?.backupsAvailable)
  );
}

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
