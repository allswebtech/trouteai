// Microsoft 365 Copilot (web): an error read from the stream (or thrown by the turn) reaches the
// caller only through sanitizeErrorMessage, as Copilot (web) does. The executor now builds every
// error body in m365ExecutorOutput.ts (m365Failure): a typed error's message is sanitized, any
// other error becomes a fixed generic text. The check reads that source and runs m365Failure.
// Run from the repository root:
//   sh tests/checks/run.sh check-should-m365-stream-error.mts
import fs from "node:fs";
import path from "node:path";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const dir = path.join(import.meta.dirname, "../../open-sse/executors");
const output = fs.readFileSync(path.join(dir, "m365ExecutorOutput.ts"), "utf8");
const m365 = fs.readFileSync(path.join(dir, "copilot-m365-web.ts"), "utf8");
const web = fs.readFileSync(path.join(dir, "copilot-web.ts"), "utf8");

check(
  "copilot-web sanitizes its stream error (the reference)",
  /sanitizeErrorMessage\(streamError\)/.test(web)
);
check(
  "copilot-m365 answers its stream error through sanitizeErrorMessage",
  /message:\s*sanitizeErrorMessage\(typed\.message\)/.test(output)
);
check(
  "copilot-m365 never answers a raw error",
  !/errorResponse\(\s*(streamError|error|earlyError)\s*\)/.test(m365) &&
    !/message:\s*(error|streamError)(\.message)?\s*[,}]/.test(output) &&
    !/String\(\s*error\s*\)/.test(output)
);

const { m365Failure, M365ExecutorError } = await import("../../open-sse/executors/m365ExecutorOutput.ts");
const leaky = new Error("socket closed: token=sk-abc123 at /srv/app/node_modules/ws/lib/x.js");
const untyped = m365Failure(leaky, "m365").body.error.message as string;
check(
  "an untyped error answers a fixed text, not its own message",
  !untyped.includes("sk-abc123") && !untyped.includes("/srv/app"),
  untyped
);
const typed = m365Failure(
  new M365ExecutorError(502, "m365_executor_error", "turn failed at /srv/app/x.js\n    at frame (y.js:1:1)"),
  "m365"
).body.error.message as string;
check(
  "a typed error answers its message sanitized",
  !typed.includes("/srv/app") && !typed.includes("at frame"),
  typed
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
