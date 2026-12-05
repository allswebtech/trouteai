// The full export (Settings > Storage, GET /api/db-backups/exportAll) packs a copy of the
// database with tar in the temp folder, which other users of the computer share. Its folder and
// archive had names anyone can guess (the time to the second), so a file or link planted under
// that name was written through. They now sit in a private folder of the export's own. The
// archive is unchanged. In-process; the temp folder is a throwaway one. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g8-export-all-temp.mts
import { execFileSync } from "node:child_process";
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
const sharedTmp = fs.mkdtempSync(path.join(dataDir, "shared-tmp-"));
fs.chmodSync(sharedTmp, 0o1777);
process.env.TMPDIR = sharedTmp;

const { GET } = await import("../../src/app/api/db-backups/exportAll/route.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
await updateSettings({ requireLogin: false });

// Another user plants links under the names of the next seconds.
const victim = path.join(dataDir, "someone-elses-file.txt");
fs.writeFileSync(victim, "keep me");
const planted: string[] = [];
const start = Date.now();
for (let s = -1; s <= 15; s++) {
  const ts = new Date(start + s * 1000).toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const link = path.join(sharedTmp, `trouteai-full-backup-${ts}.tar.gz`);
  fs.symlinkSync(victim, link);
  planted.push(link);
}

const url = "http://localhost:20340/api/db-backups/exportAll";
const res = await GET(new Request(url) as never);
const archive = Buffer.from(await res.arrayBuffer());
check(
  "the archive is not written through a planted link",
  fs.readFileSync(victim, "utf8") === "keep me",
  fs.readFileSync(victim).subarray(0, 4).toString("hex")
);
for (const link of planted) fs.rmSync(link, { force: true });
check(
  "the full export still answers 200 with a gzip archive",
  res.status === 200 && archive[0] === 0x1f && archive[1] === 0x8b,
  `status ${res.status}`
);
const left = fs.readdirSync(sharedTmp);
check("a full export leaves nothing in the temp folder", left.length === 0, left.join(" "));

const out = fs.mkdtempSync(path.join(dataDir, "unpack-"));
fs.writeFileSync(path.join(out, "a.tar.gz"), archive);
let names: string[] = [];
try {
  names = execFileSync("tar", ["-tzf", path.join(out, "a.tar.gz")], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
} catch {
  names = [];
}
check(
  "the archive keeps its one top folder and the database copy",
  names.length > 0 &&
    names.every((n) => /^trouteai-export-[^/]+\//.test(n)) &&
    names.some((n) => n.endsWith("/storage.sqlite")),
  names.slice(0, 3).join(" ")
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
