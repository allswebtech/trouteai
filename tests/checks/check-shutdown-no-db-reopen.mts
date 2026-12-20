// A stop never opens the database again after it closed it (src/lib/gracefulShutdown.ts).
// The close checkpoints the write-ahead log and removes it; the settings hot reload watches the
// data folder, saw that change and read the settings, and the read opened the database again,
// with the whole start sequence (migrations, a full quick_check) run synchronously. On a large
// database on a busy disk that held the event loop past the service manager's stop wait, so the
// timer that ends a stuck stop could not run and the process was killed.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-shutdown-no-db-reopen.mts
import { spawn } from "node:child_process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

process.on("warning", () => {});

const mode = process.env.SHUTDOWN_REOPEN_CHILD;

if (mode === "server") {
  // As a running server: the database open, the modules the stop uses loaded, the settings hot
  // reload watching the data folder, the stop handlers registered.
  const { getDbInstance } = await import("../../src/lib/db/core.ts");
  getDbInstance();
  await Promise.all([
    import("../../src/lib/providers/connectionFollowUps.ts"),
    import("../../src/lib/webhooks/webhookQueue.ts"),
    import("../../src/lib/spend/batchWriter.ts"),
    import("../../src/lib/logRotation.ts"),
    import("../../src/shared/utils/loggerResource.ts"),
    import("../../src/lib/usage/callLogs.ts"),
    import("../../src/lib/db/proxyTraffic.ts"),
  ]);
  const { startRuntimeConfigHotReload } = await import("../../src/lib/config/hotReload.ts");
  startRuntimeConfigHotReload();
  const { initGracefulShutdown } = await import("../../src/lib/gracefulShutdown.ts");
  initGracefulShutdown();
  setInterval(() => {}, 1000);
  // Let the first hot reload check (it runs at its start) finish before the stop.
  setTimeout(() => console.log("ready"), 1500);
} else if (mode === "late") {
  // A caller that reaches the database after the stop closed it (a timer, a request cut by the
  // stop) gets an error instead of a database opened again.
  const { getDbInstance, shutdownDbInstance } = await import("../../src/lib/db/core.ts");
  getDbInstance();
  await shutdownDbInstance();
  console.log("late: closed");
  try {
    getDbInstance();
    console.log("late: opened");
  } catch (error) {
    console.log(`late: refused ${(error as { code?: string }).code || (error as Error).name}`);
  }
  process.exit(0);
} else {
  let failed = 0;
  const check = (name: string, ok: boolean, detail = "") => {
    if (!ok) failed++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  };
  const file = fileURLToPath(import.meta.url);

  const run = async (childMode: string) => {
    const proc = spawn(process.execPath, [...process.execArgv, file], {
      env: { ...process.env, SHUTDOWN_REOPEN_CHILD: childMode, SHUTDOWN_TIMEOUT_MS: "1000" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const lines: string[] = [];
    let signalledAt = 0;
    readline.createInterface({ input: proc.stdout! }).on("line", (line) => {
      lines.push(line);
      if (line === "ready") {
        signalledAt = Date.now();
        proc.kill("SIGTERM");
      }
    });
    readline.createInterface({ input: proc.stderr! }).on("line", (line) => lines.push(line));
    const bound = setTimeout(() => proc.kill("SIGKILL"), 60_000);
    const code = await new Promise<number | null>((resolve) => proc.on("exit", resolve));
    clearTimeout(bound);
    return { code, lines, stopMs: signalledAt ? Date.now() - signalledAt : -1 };
  };

  const server = await run("server");
  const closedAt = server.lines.findIndex((l) =>
    l.includes("[Shutdown] SQLite database checkpointed and closed")
  );
  const reopened = server.lines
    .slice(closedAt + 1)
    .filter((l) => l.includes("[DB] Driver:") || l.includes("SQLite database ready")).length;
  check(
    "the stop closes the database once and never opens it again",
    closedAt >= 0 && reopened === 0,
    `closed line ${closedAt >= 0 ? "seen" : "missing"}, opened again ${reopened} time(s)`
  );
  check(
    "the stop ends with exit 0 and its last line, in less than 5 s",
    server.code === 0 &&
      server.lines.some((l) => l.includes("[Shutdown] Bye.")) &&
      server.stopMs >= 0 &&
      server.stopMs < 5000,
    `exit ${server.code}, ${server.stopMs} ms`
  );

  const late = await run("late");
  const answer =
    late.lines.find((l) => l.startsWith("late: opened") || l.startsWith("late: refused")) ||
    "no answer";
  check(
    "a database call after the stop closed it is refused, not a new open",
    answer === "late: refused DB_CLOSED_FOR_SHUTDOWN" &&
      !late.lines
        .slice(late.lines.indexOf("late: closed") + 1)
        .some((l) => l.includes("[DB] Driver:")),
    answer
  );

  // Such a late call is no crash: the stop goes on to its normal exit.
  const { DbClosedForShutdownError } = await import("../../src/lib/db/core.ts");
  const { shouldSwallowUncaught } = await import("../../src/shared/utils/httpClientAbortGuard.mjs");
  check(
    "a late database call left unhandled does not crash the stopping process",
    shouldSwallowUncaught(new DbClosedForShutdownError(), "unhandledRejection") &&
      !shouldSwallowUncaught(new Error("database is locked"), "unhandledRejection")
  );

  console.log(failed ? `${failed} failed` : "all passed");
  process.exit(failed ? 1 : 0);
}
