// A live backup folder (DATA_DIR/db_backups) held 2.8 GB in 7 files for a 1.38 GB database. Older
// versions named the copy made before a migration db_<time>_pre-migration.sqlite; only the newer
// db_state-<sha256>_pre-migration.sqlite copies were held to the newest two, so the old ones stayed
// for good. Older versions also made the folder 0775 and the copies 0644, and every copy holds the
// encrypted provider credentials and API keys. Now both name shapes share the limit of two (newest
// kept; manual and other backups, a leased copy and a copy being made are left alone), the prune that
// runs after start makes the folder 0700 and the app's own files in it 0600 (links and other files
// are left as they are), and new copies are owner-only under a loose umask too.
// Files in a temporary folder only. Run from the repository root:
//   sh tests/checks/run.sh check-backup-legacy-copies.mts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const retention = await import("../../src/lib/db/backupRetention.ts");
const { pruneBackupDirectory, acquireSnapshotLease, MAX_DB_BACKUPS } = retention;
const hardenBackupDirectory = (retention as Record<string, unknown>).hardenBackupDirectory as
  ((dir: string) => { tightened: number; failed: number }) | undefined;
const { pruneDbBackupsOutsideMigrationWindow } =
  await import("../../src/lib/db/cleanup/backupPrune.ts");

const root = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), "backup-legacy-"));
const DAY = 24 * 60 * 60 * 1000;
const now = Date.now();
const sha = (n: number) => n.toString(16).padStart(64, "0");
const state = (n: number) => `db_state-${sha(n)}_pre-migration.sqlite`;
const modeOf = (p: string) => fs.lstatSync(p).mode & 0o777;
const octal = (m: number) => m.toString(8).padStart(4, "0");
const left = (dir: string) => fs.readdirSync(dir).sort();
const keepDefaults = { maxFiles: MAX_DB_BACKUPS, retentionDays: 0 };

function put(dir: string, name: string, ageDays: number, mode: number) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, "x".repeat(4096));
  fs.chmodSync(file, mode);
  const at = new Date(now - ageDays * DAY);
  fs.utimesSync(file, at, at);
  return file;
}
function folder(mode: number) {
  const dir = fs.mkdtempSync(path.join(root, "backups-"));
  fs.chmodSync(dir, mode);
  return dir;
}

check(
  "the step that makes the folder owner-only exists",
  typeof hardenBackupDirectory === "function"
);

// The live folder, through the scheduled prune with the stored (default) settings.
{
  const dir = folder(0o775);
  const outside = fs.mkdtempSync(path.join(root, "outside-"));
  const linkedTarget = put(outside, "db_target.sqlite", 1, 0o644);
  const secondNameTarget = put(outside, "db_second.sqlite", 1, 0o644);
  const oldCopies = [
    put(dir, "db_2026-11-11T08-53-37-514Z_pre-migration.sqlite", 36, 0o644),
    put(dir, "db_2026-11-24T16-19-13-189Z_pre-migration.sqlite", 23, 0o644),
    put(dir, "db_2026-11-25T05-36-30-831Z_pre-migration.sqlite", 22, 0o644),
    put(dir, "db_2026-12-10T08-28-27-626Z_pre-migration.sqlite", 7, 0o600),
  ].map((f) => path.basename(f));
  const oldKey = path.basename(
    put(dir, "db_2026-11-24T16-19-13-189Z_pre-migration.sqlite-key", 23, 0o644)
  );
  const manual = path.basename(put(dir, "db_2026-11-11T08-55-11-338Z_manual.sqlite", 36, 0o644));
  const manualKey = path.basename(
    put(dir, "db_2026-11-11T08-55-11-338Z_manual.sqlite-key", 36, 0o644)
  );
  const newest = path.basename(put(dir, state(0xca53e6), 4, 0o600));
  const second = path.basename(put(dir, state(0xe8abf8), 5, 0o600));
  put(dir, "notes.txt", 30, 0o644);
  fs.symlinkSync(linkedTarget, path.join(dir, "db_linked_manual.sqlite"));
  fs.linkSync(secondNameTarget, path.join(dir, "db_second-name_manual.sqlite"));

  const result = pruneDbBackupsOutsideMigrationWindow({ backupDir: dir });
  const names = left(dir);
  check(
    "old-style copies made before a migration beyond the newest two are removed",
    oldCopies.every((n) => !names.includes(n)),
    names.join(", ")
  );
  check(
    "the newest two copies made before a migration stay",
    names.includes(newest) && names.includes(second)
  );
  check("the key file of a removed copy goes with it", !names.includes(oldKey));
  check(
    "a manual backup and its key file stay",
    names.includes(manual) && names.includes(manualKey)
  );
  check(
    "four copies are counted as removed",
    result.deletedBackupFamilies === 4,
    JSON.stringify(result)
  );
  check("the folder becomes 0700", modeOf(dir) === 0o700, octal(modeOf(dir)));
  const loose = [manual, manualKey, newest, second].filter(
    (n) => modeOf(path.join(dir, n)) !== 0o600
  );
  check(
    "every backup file left becomes 0600",
    loose.length === 0,
    loose.map((n) => `${n} ${octal(modeOf(path.join(dir, n)))}`).join(", ")
  );
  check(
    "a file the app did not make keeps its name and mode",
    names.includes("notes.txt") && modeOf(path.join(dir, "notes.txt")) === 0o644
  );
  check(
    "a link is not followed out of the folder",
    fs.lstatSync(path.join(dir, "db_linked_manual.sqlite")).isSymbolicLink() &&
      modeOf(linkedTarget) === 0o644,
    octal(modeOf(linkedTarget))
  );
  check(
    "a second name of a file outside the folder is not changed",
    modeOf(secondNameTarget) === 0o644,
    octal(modeOf(secondNameTarget))
  );
  const again = pruneDbBackupsOutsideMigrationWindow({ backupDir: dir });
  check(
    "a second pass removes nothing",
    again.deletedBackupFamilies === 0 && left(dir).join() === names.join(),
    JSON.stringify(again)
  );
}

// An install that has only old-style copies keeps the newest two of them.
{
  const dir = folder(0o700);
  put(dir, "db_2026-10-01T00-00-00-000Z_pre-migration.sqlite", 30, 0o600);
  put(dir, "db_2026-10-11T00-00-00-000Z_pre-migration.sqlite", 20, 0o600);
  put(dir, "db_2026-10-21T00-00-00-000Z_pre-migration.sqlite", 10, 0o600);
  put(dir, "db_2026-09-01T00-00-00-000Z_manual.sqlite", 60, 0o600);
  pruneBackupDirectory({ backupDir: dir, ...keepDefaults });
  check(
    "only old-style copies: the newest two stay, the oldest goes, the manual one stays",
    left(dir).join() ===
      [
        "db_2026-09-01T00-00-00-000Z_manual.sqlite",
        "db_2026-10-11T00-00-00-000Z_pre-migration.sqlite",
        "db_2026-10-21T00-00-00-000Z_pre-migration.sqlite",
      ].join(),
    left(dir).join(", ")
  );
}

// Both name shapes are ordered by date together.
{
  const dir = folder(0o700);
  put(dir, "db_2026-12-15T00-00-00-000Z_pre-migration.sqlite", 1, 0o600);
  put(dir, state(1), 5, 0o600);
  put(dir, state(2), 10, 0o600);
  pruneBackupDirectory({ backupDir: dir, ...keepDefaults });
  check(
    "a newer old-style copy outranks an older content-addressed one",
    left(dir).join() ===
      ["db_2026-12-15T00-00-00-000Z_pre-migration.sqlite", state(1)].sort().join(),
    left(dir).join(", ")
  );
}

// The only copy made before a migration stays, however old it is.
{
  const dir = folder(0o700);
  put(dir, "db_2025-11-01T00-00-00-000Z_pre-migration.sqlite", 400, 0o600);
  put(dir, "db_2026-12-01T00-00-00-000Z_manual.sqlite", 15, 0o600);
  const result = pruneBackupDirectory({ backupDir: dir, ...keepDefaults });
  check(
    "the only copy made before a migration stays",
    result.deletedBackupFamilies === 0,
    left(dir).join(", ")
  );
}

// The copy a running migration holds stays past the limit until the migration lets it go.
{
  const dir = folder(0o700);
  const held = put(dir, state(1), 30, 0o600);
  put(dir, state(2), 20, 0o600);
  put(dir, state(3), 10, 0o600);
  const release = acquireSnapshotLease(dir, held);
  pruneBackupDirectory({ backupDir: dir, ...keepDefaults });
  check("a copy a running migration holds is kept", fs.existsSync(held));
  release();
  pruneBackupDirectory({ backupDir: dir, ...keepDefaults });
  check("once the migration is over it counts like the others", !fs.existsSync(held));
}

// While a copy is being made, the scheduled prune deletes nothing, but still makes the folder private.
{
  const dir = folder(0o775);
  fs.mkdtempSync(path.join(dir, ".migration-snapshot-"));
  const copies = [30, 20, 10].map((age, i) =>
    put(dir, `db_2026-10-0${i + 1}T00-00-00-000Z_pre-migration.sqlite`, age, 0o644)
  );
  const portable = path.join(dir, `${state(7)}.snapshot`);
  fs.mkdirSync(portable);
  fs.chmodSync(portable, 0o755);
  const portableFile = put(portable, "snapshot.sqlite", 40, 0o644);
  pruneDbBackupsOutsideMigrationWindow({ backupDir: dir });
  check(
    "while a copy is being made nothing is removed",
    copies.every((f) => fs.existsSync(f)) && fs.existsSync(portableFile)
  );
  check(
    "the copies still become 0600 and the folder 0700",
    copies.every((f) => modeOf(f) === 0o600) && modeOf(dir) === 0o700,
    [...copies, dir].map((f) => octal(modeOf(f))).join(" ")
  );
  check(
    "a copy published as a folder becomes 0700 with its file 0600",
    modeOf(portable) === 0o700 && modeOf(portableFile) === 0o600,
    `${octal(modeOf(portable))} ${octal(modeOf(portableFile))}`
  );
}

// A backup folder that is a link is left alone, and so is what it points to.
{
  const target = folder(0o775);
  const inside = put(target, "db_2026-12-01T00-00-00-000Z_manual.sqlite", 1, 0o644);
  const link = path.join(fs.mkdtempSync(path.join(root, "linked-")), "db_backups");
  fs.symlinkSync(target, link);
  if (hardenBackupDirectory) hardenBackupDirectory(link);
  check(
    "a linked backup folder is not followed",
    Boolean(hardenBackupDirectory) && modeOf(target) === 0o775 && modeOf(inside) === 0o644,
    `${octal(modeOf(target))} ${octal(modeOf(inside))}`
  );
}

// New copies are owner-only even when the process umask lets the group read (0002).
{
  const { createPreMigrationBackup } =
    await import("../../src/lib/db/migrationRunner/preMigrationBackup.ts");
  const { tryOpenSync } = await import("../../src/lib/db/adapters/driverFactory.ts");
  const { createManagedDbBackup } = await import("../../src/lib/db/managedBackup.ts");
  const { backupDbFileAwaited } = await import("../../src/lib/db/backup.ts");
  const previousUmask = process.umask(0o002);
  try {
    const home = fs.mkdtempSync(path.join(root, "upgrade-"));
    const backupDir = path.join(home, "db_backups");
    fs.mkdirSync(backupDir);
    fs.chmodSync(backupDir, 0o775);
    const db = tryOpenSync(path.join(home, "storage.sqlite"), {});
    if (!db) throw new Error("no SQLite driver for the check");
    db.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('the state before the upgrade');");
    const receipt = createPreMigrationBackup(db);
    check(
      "the copy before a migration is 0600 and a folder made 0775 before becomes 0700",
      Boolean(receipt) && modeOf(String(receipt?.path)) === 0o600 && modeOf(backupDir) === 0o700,
      `${receipt ? octal(modeOf(receipt.path)) : "no copy"} ${octal(modeOf(backupDir))}`
    );

    const freshHome = fs.mkdtempSync(path.join(root, "fresh-"));
    const freshDb = tryOpenSync(path.join(freshHome, "storage.sqlite"), {});
    if (!freshDb) throw new Error("no SQLite driver for the check");
    freshDb.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('a first upgrade');");
    createPreMigrationBackup(freshDb);
    freshDb.close();
    const freshDir = path.join(freshHome, "db_backups");
    check(
      "a backup folder made for that copy is 0700",
      modeOf(freshDir) === 0o700,
      octal(modeOf(freshDir))
    );

    const managedDir = folder(0o700);
    createManagedDbBackup(db, "health-check-repair", managedDir);
    db.close();
    const managed = left(managedDir).filter((n) => n.endsWith("_health-check-repair.sqlite"));
    check(
      "a copy before a repair is 0600",
      managed.length === 1 && modeOf(path.join(managedDir, managed[0])) === 0o600,
      managed.map((n) => octal(modeOf(path.join(managedDir, n)))).join(" ")
    );

    const dataBackups = path.join(root, "db_backups");
    const existedBefore = fs.existsSync(dataBackups);
    const copy = await backupDbFileAwaited("manual", { mandatory: true });
    const copyFile = copy ? path.join(dataBackups, copy.filename) : "";
    check(
      "a manual backup is 0600 in a 0700 folder",
      Boolean(copy) &&
        modeOf(copyFile) === 0o600 &&
        (existedBefore || modeOf(dataBackups) === 0o700),
      copy ? `${octal(modeOf(copyFile))} ${octal(modeOf(dataBackups))}` : "no copy"
    );
  } finally {
    process.umask(previousUmask);
  }
}

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
