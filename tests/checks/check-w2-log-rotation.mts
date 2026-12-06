// The log clean-up (src/lib/logRotation.ts) deletes only the copies rotation made
// (<name>.YYYY-MM-DD_HHmmss<ext>). The log folder can be one the operator shares through
// APP_LOG_FILE_PATH, so another file whose name merely starts with the log's name stays.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-log-rotation.mts
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

process.on("warning", () => {});
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { cleanupOldLogs, cleanupOverflowLogs } = await import("../../src/lib/logRotation.ts");

const dir = join(process.env.DATA_DIR || ".", "check-logs");
mkdirSync(dir, { recursive: true });
const logPath = join(dir, "app.log");
const day = 24 * 60 * 60 * 1000;
const put = (name: string, ageDays: number) => {
  const p = join(dir, name);
  writeFileSync(p, "x\n");
  const t = new Date(Date.now() - ageDays * day);
  utimesSync(p, t, t);
  return p;
};

put("app.log", 0);
const newest = put("app.2026-01-03_000000.log", 1);
const older = put("app.2026-01-02_000000.log", 2);
const other = put("app.settings-backup.log", 3);
cleanupOverflowLogs(logPath, 1);
check("overflow clean-up keeps the newest rotated file", existsSync(newest));
check("overflow clean-up removes an older rotated file", !existsSync(older));
check("overflow clean-up keeps a file rotation did not make", existsSync(other));

const oldRotated = put("app.2025-10-01_000000.log", 30);
const oldOther = put("app.notes.log", 30);
cleanupOldLogs(logPath, 7);
check("age clean-up removes an old rotated file", !existsSync(oldRotated));
check("age clean-up keeps a file rotation did not make", existsSync(oldOther));
check("the current log is kept", existsSync(logPath));

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
