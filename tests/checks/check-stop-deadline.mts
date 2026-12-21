// The `trouteai` command ends a server that does not stop in time (bin/cli/stop-deadline.mjs),
// also when it is started with a heap flag of its own, as SixPanel starts it.
// The server's own hard exit is a timer, and a timer cannot run while synchronous work holds the
// event loop; the command, a separate process, can still end it before the service manager's
// stop wait (90 s under systemd) kills both.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-stop-deadline.mts
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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

// The command itself, started as SixPanel starts it (sixpanel.json `start`, a heap flag on the
// line): its child, stuck at the stop, is ended at the deadline and the command exits 1. The
// child is a stand-in (a preload that never hands over to the server), so no server and no port.
if (process.platform !== "win32") {
  const deploy = JSON.parse(fs.readFileSync("sixpanel.json", "utf8"));
  const [nodeWord, ...startArgs] = String(deploy.start).split(/\s+/);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trouteai-stop-deadline-"));
  const preload = path.join(tmp, "stuck-child.mjs");
  fs.writeFileSync(
    preload,
    [
      "if (process.env.__TROUTEAI_HEAP_CHILD) {",
      "  process.prependListener('SIGTERM', () => { const end = Date.now() + 60000; while (Date.now() < end) {} });",
      "  setInterval(() => {}, 1000);",
      "  console.log('STUCK-CHILD ' + JSON.stringify({ pid: process.pid, execArgv: process.execArgv }));",
      "  await new Promise(() => {});",
      "}",
    ].join("\n")
  );
  const command = spawn(process.execPath, startArgs, {
    cwd: process.cwd(),
    env: {
      ...process.env,
      // The shortest wait (no drain): 12.5 s.
      SHUTDOWN_TIMEOUT_MS: "0",
      PORT: "0",
      NODE_OPTIONS: `--import ${preload} ${process.env.NODE_OPTIONS ?? ""}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  command.stderr!.on("data", (chunk) => (err += chunk));
  const childLine = await new Promise<string | null>((resolve) => {
    const giveUp = setTimeout(() => resolve(null), 30_000);
    command.stdout!.on("data", (chunk) => {
      out += chunk;
      const line = out.split("\n").find((l) => l.startsWith("STUCK-CHILD "));
      if (line) {
        clearTimeout(giveUp);
        resolve(line);
      }
    });
    command.once("exit", () => resolve(null));
  });
  const child = childLine
    ? (JSON.parse(childLine.slice("STUCK-CHILD ".length)) as { pid: number; execArgv: string[] })
    : null;
  check(
    "the SixPanel start line runs the server as a child of the command, with its heap flag",
    nodeWord === "node" &&
      child !== null &&
      child.pid !== command.pid &&
      child.execArgv.filter((a) => a.startsWith("--max-old-space-size")).join() ===
        startArgs.filter((a) => a.startsWith("--max-old-space-size")).join(),
    JSON.stringify({ start: deploy.start, child: child?.execArgv ?? out.slice(0, 200) })
  );
  const t1 = Date.now();
  const commandExit = child
    ? await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
        const giveUp = setTimeout(() => {
          command.kill("SIGKILL");
          resolve({ code: null, signal: "timed out" });
        }, 45_000);
        command.once("exit", (code, signal) => {
          clearTimeout(giveUp);
          resolve({ code, signal });
        });
        command.kill("SIGTERM");
      })
    : { code: null, signal: "no child" };
  const waited = Date.now() - t1;
  let childGone = false;
  if (child) {
    try {
      process.kill(child.pid, 0);
    } catch {
      childGone = true;
    }
    if (!childGone) process.kill(child.pid, "SIGKILL");
  }
  command.kill("SIGKILL");
  fs.rmSync(tmp, { recursive: true, force: true });
  check(
    "the command ends its stuck server at the deadline and exits 1",
    commandExit.code === 1 &&
      childGone &&
      waited >= 12_000 &&
      /did not stop within 13 s of the signal; ended it/.test(err),
    JSON.stringify({ ...commandExit, waited, childGone, err: err.trim().slice(-160) })
  );
} else {
  console.log("SKIP  the command's own deadline (Windows: the command does not forward stops)");
}

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
