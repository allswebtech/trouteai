// Database export and import (Settings > Storage) pass a full copy of the database through the
// temp folder, which other users of the computer share. The copy sits in a private folder of
// its own: no other user can read it, nothing is left after a failed export, and an upload is
// never written through a link someone planted under a guessable name. Export and import
// still work. In-process; the temp folder is a throwaway one. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g8-db-backup-temp.mts
import fs from "node:fs";
import path from "node:path";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const dataDir = process.env.DATA_DIR;
if (!dataDir) throw new Error("DATA_DIR must be set");
// A temp folder shared like /tmp: everyone may write into it.
const sharedTmp = fs.mkdtempSync(path.join(dataDir, "shared-tmp-"));
fs.chmodSync(sharedTmp, 0o1777);
process.env.TMPDIR = sharedTmp;
process.umask(0o022);

const { GET: exportGet } = await import("../../src/app/api/db-backups/export/route.ts");
const { POST: importPost } = await import("../../src/app/api/db-backups/import/route.ts");
const { getDbInstance } = await import("../../src/lib/db/core.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
await updateSettings({ requireLogin: false });

const left = () => fs.readdirSync(sharedTmp);
const othersCanRead = (file: string) => {
  // Readable by another user only if the file is and every folder up to the shared one is.
  if ((fs.statSync(file).mode & 0o004) === 0) return false;
  for (let dir = path.dirname(file); dir !== sharedTmp; dir = path.dirname(dir)) {
    if ((fs.statSync(dir).mode & 0o001) === 0) return false;
  }
  return true;
};

const db = getDbInstance() as unknown as { backup: (dest: string) => Promise<void> };
const realBackup = db.backup.bind(db);
let copyReadable: boolean | null = null;
db.backup = async (dest: string) => {
  await realBackup(dest);
  copyReadable = othersCanRead(dest);
  throw new Error("made-up failure after the copy");
};
let res = await exportGet(new Request("http://localhost:20340/api/db-backups/export"));
check("a failed export answers 500", res.status === 500, `status ${res.status}`);
check("the database copy cannot be read by other users", copyReadable === false, String(copyReadable));
check("a failed export leaves nothing in the temp folder", left().length === 0, left().join(" "));
// Each step below is judged on its own: clear what an earlier step left.
const clearShared = () => {
  for (const name of left()) fs.rmSync(path.join(sharedTmp, name), { recursive: true, force: true });
};
clearShared();

db.backup = realBackup;
res = await exportGet(new Request("http://localhost:20340/api/db-backups/export"));
const exported = Buffer.from(await res.arrayBuffer());
check(
  "the export still downloads the database",
  res.status === 200 && exported.subarray(0, 15).toString() === "SQLite format 3",
  `status ${res.status}, ${exported.length} bytes`
);
check("a good export leaves nothing in the temp folder", left().length === 0, left().join(" "));

const victim = path.join(dataDir, "someone-elses-file.txt");
fs.writeFileSync(victim, "keep me");
const fixedNow = 1_700_000_000_000;
const planted = path.join(sharedTmp, `trouteai-import-${fixedNow}.sqlite`);
fs.symlinkSync(victim, planted);
const upload = (body: Buffer) =>
  importPost(
    new Request("http://localhost:20340/api/db-backups/import?filename=upload.sqlite", {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body,
    })
  );
const realNow = Date.now;
Date.now = () => fixedNow;
try {
  res = await upload(Buffer.alloc(5000, 0x41));
} finally {
  Date.now = realNow;
}
check("an upload that is no database answers 400", res.status === 400, `status ${res.status}`);
check(
  "the upload is not written through a planted link",
  fs.readFileSync(victim, "utf8") === "keep me",
  fs.readFileSync(victim, "utf8").slice(0, 20)
);
fs.rmSync(planted, { force: true });
check("a refused upload leaves nothing in the temp folder", left().length === 0, left().join(" "));
clearShared();

res = await upload(exported);
const imported = (await res.json()) as { imported?: boolean };
check("the import of an exported database still works", res.status === 200 && imported.imported === true, JSON.stringify(imported).slice(0, 120));
check("a good import leaves nothing in the temp folder", left().length === 0, left().join(" "));

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
