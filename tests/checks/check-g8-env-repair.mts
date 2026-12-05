// /api/system/env/repair (Providers page, "Repair .env") reads .env.example and copies .env in the
// app folder. When that fails, the answer is a plain text, not the file system error with the
// absolute paths of this computer; after a repair it names the backup by its file name only.
// The repair itself still works. In-process; it works in a throwaway folder, never the app's.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g8-env-repair.mts
import fs from "node:fs";
import path from "node:path";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { GET, POST } = await import("../../src/app/api/system/env/repair/route.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
await updateSettings({ requireLogin: false });

const dataDir = process.env.DATA_DIR;
if (!dataDir) throw new Error("DATA_DIR must be set");
const work = fs.mkdtempSync(path.join(dataDir, "env-repair-"));
const example = path.join(work, ".env.example");
const env = path.join(work, ".env");
// The repair reads only the entries under this heading of .env.example.
fs.writeFileSync(example, "# made-up example\n# OAUTH PROVIDER CREDENTIALS\nG8_ONE=1\nG8_TWO=2\n");
fs.writeFileSync(env, "G8_ONE=1\n");
process.chdir(work);

const url = "http://localhost:20340/api/system/env/repair";
const leaks = (text: string) => text.includes(work) || /EACCES|copyfile|open '/.test(text);

let res: Response;
let text: string;
// A file without permissions is the failure; root reads it anyway, so these cases need a user.
if (process.getuid?.() === 0) {
  write("SKIP  the failure cases need a user other than root");
} else {
  fs.chmodSync(example, 0o000);
  res = await GET(new Request(url));
  text = await res.text();
  check("a failed read answers 500", res.status === 500, `status ${res.status}`);
  check("the read failure names no file of this computer", !leaks(text), text.slice(0, 160));
  fs.chmodSync(example, 0o600);

  fs.chmodSync(env, 0o000);
  res = await POST(new Request(url, { method: "POST" }));
  text = await res.text();
  check("a failed backup answers 500", res.status === 500, `status ${res.status}`);
  check("the backup failure names no file of this computer", !leaks(text), text.slice(0, 160));
  fs.chmodSync(env, 0o600);
}

res = await POST(new Request(url, { method: "POST" }));
const body = (await res.json()) as { success?: boolean; backupPath?: string; added?: number };
const backups = fs.readdirSync(work).filter((f) => f.startsWith(".env.backup-"));
check(
  "the repair still adds the missing entry and keeps a backup",
  res.status === 200 && body.success === true && body.added === 1 && backups.length === 1 &&
    fs.readFileSync(env, "utf8").includes("G8_TWO=2"),
  JSON.stringify(body).slice(0, 160)
);
check(
  "the answer names the backup by its file name only",
  typeof body.backupPath === "string" && body.backupPath === backups[0],
  String(body.backupPath)
);

res = await GET(new Request(url));
const plan = (await res.json()) as { missingCount?: number };
check("the status read still works", res.status === 200 && plan.missingCount === 0, JSON.stringify(plan));

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
