// The `trouteai` command ends a server that does not stop in time (bin/cli/stop-deadline.mjs).
// The server's own hard exit is a timer, and a timer cannot run while synchronous work holds the
// event loop; the command, a separate process, can still end it before the service manager's
// stop wait (90 s under systemd) kills both.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-stop-deadline.mts
import { spawn } from "node:child_process";

const { armStopDeadline, resolveStopDeadlineMs } = await import("../../bin/cli/stop-deadline.mjs");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

check(
  "the wait is the drain, the clean-up limit and 10 s",
  resolveStopDeadlineMs(undefined) === 19_500 &&
    resolveStopDeadlineMs("1000") === 13_500 &&
    resolveStopDeadlineMs("abc") === 19_500 &&
    resolveStopDeadlineMs("") === 19_500,
  [undefined, "1000", "abc"].map((v) => resolveStopDeadlineMs(v)).join(", ")
);

const start = (script: string) =>
  new Promise<ReturnType<typeof spawn>>((resolve) => {
    const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
    child.stdout!.once("data", () => resolve(child));
  });
const exited = (child: ReturnType<typeof spawn>) =>
  new Promise<{ code: number | null; signal: string | null }>((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal }))
  );

// A server stuck in synchronous work: the stop signal is never handled.
const stuck = await start(
  "process.on('SIGTERM', () => {}); console.log('ready'); const end = Date.now() + 20000; while (Date.now() < end) {}"
);
let killedNote = false;
const t0 = Date.now();
stuck.kill("SIGTERM");
armStopDeadline(stuck, 600, () => (killedNote = true));
const stuckExit = await exited(stuck);
const took = Date.now() - t0;
check(
  "a server that does not stop is ended at the deadline",
  stuckExit.signal === "SIGKILL" && killedNote && took < 5000,
  `${stuckExit.signal}, ${took} ms`
);

// A server that stops by itself is left alone.
const clean = await start(
  "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 100)); console.log('ready'); setInterval(() => {}, 1000)"
);
let cleanNote = false;
clean.kill("SIGTERM");
armStopDeadline(clean, 2000, () => (cleanNote = true));
const cleanExit = await exited(clean);
await new Promise((r) => setTimeout(r, 2200));
check(
  "a server that stops in time keeps its own exit",
  cleanExit.code === 0 && cleanExit.signal === null && !cleanNote,
  `code ${cleanExit.code}, signal ${cleanExit.signal}`
);

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
