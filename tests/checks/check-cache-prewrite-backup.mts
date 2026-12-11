// Saving settings, database or cache settings, or proxy settings takes the "pre-write" backup
// before the write and waits for it, so the backup holds the values from before the write. The
// backup after the write is gone. A failed or skipped snapshot never blocks the write.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-prewrite-backup.mts
process.on("warning", () => {});
import fs from "node:fs";
import path from "node:path";

// Automatic backups are off in a process whose arguments look like a test run (this file sits in
// tests/). This check is about those backups, so it hides those arguments from that gate.
const looksLikeTest = (arg: string) => /(^|[\\/.-])tests?([\\/.-]|$)/i.test(arg);
process.argv = process.argv.filter((arg) => !looksLikeTest(arg));
process.execArgv = process.execArgv.filter((arg) => !looksLikeTest(arg));
delete process.env.DISABLE_SQLITE_AUTO_BACKUP;

const { getDbInstance } = await import("../../src/lib/db/core.ts");
const { updateSettings, getSettings } = await import("../../src/lib/db/settings.ts");
const { backupDbFile, backupDbFileAwaited, getAutoBackupFrequencySetting } = await import(
  "../../src/lib/db/backup.ts"
);
const Database = (await import("better-sqlite3")).default;

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const db = getDbInstance();
const backupDir = path.join(process.env.DATA_DIR as string, "db_backups");
const preWriteBackups = () =>
  fs.existsSync(backupDir)
    ? fs
        .readdirSync(backupDir)
        .filter((f) => f.endsWith("_pre-write.sqlite"))
        .sort()
    : [];
const readProbe = (file: string) => {
  const copy = new Database(path.join(backupDir, file), { readonly: true, fileMustExist: true });
  try {
    const row = copy
      .prepare("SELECT value FROM key_value WHERE namespace = 'settings' AND key = 'probe'")
      .get() as { value: string } | undefined;
    return row ? JSON.parse(row.value) : undefined;
  } finally {
    copy.close();
  }
};

// Seed the old value without going through updateSettings (no backup, no throttle used).
db.prepare(
  "INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES ('settings', 'probe', ?)"
).run(JSON.stringify("old"));
// Automatic backups are off by default on a new database: turn them on, as a user would.
db.prepare(
  "INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES ('databaseSettings', 'backup.autoBackupEnabled', 'true')"
).run();
// Make the database big enough for a backup (the backup skips files under 4 KB).
const pad = db.prepare(
  "INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES ('pad', ?, ?)"
);
for (let i = 0; i < 50; i++) pad.run(`k${i}`, "x".repeat(200));

const before = preWriteBackups().length;
await updateSettings({ probe: "new" });
const after = preWriteBackups();
check("updateSettings wrote one pre-write backup", after.length === before + 1, after.join(","));
const latest = after.at(-1);
check(
  "the backup holds the value from before the write",
  !!latest && readProbe(latest) === "old",
  latest ? String(readProbe(latest)) : "none"
);
check("the live value is the new one", (await getSettings()).probe === "new");

// The hourly throttle still applies: a second save makes no second backup, and still writes.
await updateSettings({ probe: "newer" });
check(
  "a second save within the hour makes no new backup",
  preWriteBackups().length === after.length
);
check("and still writes", (await getSettings()).probe === "newer");

// A skipped snapshot resolves null, never throws.
check(
  "a throttled awaited backup resolves null",
  (await backupDbFileAwaited("pre-write")) === null
);

// Proxy and database-settings writes no longer back up after the write.
const src = (p: string) => fs.readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
const settingsSrc = src("src/lib/db/settings.ts");
check("settings.ts has no after-write backupDbFile call", !/backupDbFile\(/.test(settingsSrc));
check(
  "databaseSettings.ts has no after-write backupDbFile call",
  !/backupDbFile\(/.test(src("src/lib/db/databaseSettings.ts"))
);
check(
  "database and cache settings routes await the snapshot first",
  ["src/app/api/settings/database/route.ts", "src/app/api/settings/cache-config/route.ts"].every(
    (p) => {
      const s = src(p);
      const awaitAt = s.indexOf('await backupDbFileAwaited("pre-write")');
      const writeAt = s.search(/updateDatabaseSettings\((?:\{|validation)/);
      return awaitAt !== -1 && writeAt !== -1 && awaitAt < writeAt;
    }
  )
);

// Other safety copies before a change ("pre-json-import" before a settings import) follow the
// same gates: the frequency "never" that migration 046 stores in every database does not stop
// them, the throttle and the automatic backup switch do.
const importBackups = () =>
  fs.existsSync(backupDir)
    ? fs.readdirSync(backupDir).filter((f) => f.endsWith("_pre-json-import.sqlite"))
    : [];
const realNow = Date.now;
const later = (minutes: number) => {
  Date.now = () => realNow() + minutes * 60 * 1000;
};
check(
  'the database holds the frequency "never"',
  getAutoBackupFrequencySetting() === "never",
  String(getAutoBackupFrequencySetting())
);
later(61);
const importsBefore = importBackups().length;
const importPlan = backupDbFile("pre-json-import");
for (let i = 0; i < 50 && importBackups().length === importsBefore; i++) {
  await new Promise((resolve) => setTimeout(resolve, 100));
}
check(
  'a pre-json-import copy is taken under the frequency "never"',
  importPlan !== null && importBackups().length === importsBefore + 1,
  importBackups().join(",")
);
check(
  "a second pre-json-import copy within the hour is throttled",
  backupDbFile("pre-json-import") === null
);
db.prepare(
  "INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES ('databaseSettings', 'backup.autoBackupEnabled', 'false')"
).run();
later(122);
check(
  "with automatic backups off no pre-json-import copy is taken",
  backupDbFile("pre-json-import") === null
);
Date.now = realNow;

console.log(failed === 0 ? "PASS  check-cache-prewrite-backup" : `FAIL  ${failed} case(s)`);
process.exit(failed === 0 ? 0 : 1);
