// Microsoft 365 Copilot (web), a request that is not streamed: the error read from the stream was
// returned to the caller as it came, while Copilot (web) runs the same error through
// sanitizeErrorMessage. The error answer now uses the same sanitizing. Today every line the stream
// writes is sanitized already, so this is the same guard at the last step; the check reads the
// source of that step. Run from the repository root:
//   sh tests/checks/run.sh check-should-m365-stream-error.mts
import fs from "node:fs";
import path from "node:path";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const dir = path.join(import.meta.dirname, "../../open-sse/executors");
const m365 = fs.readFileSync(path.join(dir, "copilot-m365-web.ts"), "utf8");
const web = fs.readFileSync(path.join(dir, "copilot-web.ts"), "utf8");

check(
  "copilot-web sanitizes its stream error (the reference)",
  /sanitizeErrorMessage\(streamError\)/.test(web)
);
check(
  "copilot-m365 answers its stream error through sanitizeErrorMessage",
  /errorResponse\(sanitizeErrorMessage\(streamError\)\)/.test(m365)
);
check(
  "copilot-m365 never answers the raw stream error",
  !/errorResponse\(streamError\)/.test(m365)
);

const { sanitizeErrorMessage } = await import("../../open-sse/utils/error.ts");
const raw = "turn failed at /srv/app/node_modules/ws/lib/x.js\n    at frame (y.js:1:1)";
const clean = sanitizeErrorMessage(raw);
check(
  "the sanitizing drops the path and the stack lines",
  !clean.includes("/srv/app") && !clean.includes("at frame"),
  clean
);
process.exit(failed ? 1 : 0);
