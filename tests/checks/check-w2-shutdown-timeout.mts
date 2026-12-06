// A stop signal lets open requests finish first (src/lib/gracefulShutdown.ts), also when
// SHUTDOWN_TIMEOUT_MS holds a value that is not a number. As NaN, the timer that ends a stuck
// stop fired at once (Node runs a NaN delay after 1 ms): the process exited right after the
// signal, cut every open stream and skipped the spend flush and the database checkpoint.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-shutdown-timeout.mts
import { spawn } from "node:child_process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

process.on("warning", () => {});

if (process.env.SHUTDOWN_CHECK_CHILD === "1") {
  const { initGracefulShutdown, trackRequest } = await import("../../src/lib/gracefulShutdown.ts");
  initGracefulShutdown();
  const done = trackRequest();
  // The open request ends a little after the stop signal.
  process.on("SIGTERM", () => setTimeout(done, 400));
  setInterval(() => {}, 1000);
  console.log("ready");
} else {
  let failed = 0;
  const check = (name: string, ok: boolean, detail = "") => {
    if (!ok) failed++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  };
  const file = fileURLToPath(import.meta.url);

  const stopWith = async (timeout: string) => {
    const proc = spawn(process.execPath, [...process.execArgv, file], {
      env: { ...process.env, SHUTDOWN_CHECK_CHILD: "1", SHUTDOWN_TIMEOUT_MS: timeout },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const lines: string[] = [];
    readline.createInterface({ input: proc.stdout! }).on("line", (line) => {
      lines.push(line);
      if (line === "ready") proc.kill("SIGTERM");
    });
    readline.createInterface({ input: proc.stderr! }).on("line", (line) => lines.push(line));
    const bound = setTimeout(() => proc.kill("SIGKILL"), 30_000);
    const code = await new Promise<number | null>((resolve) => proc.on("exit", resolve));
    clearTimeout(bound);
    return { code, out: lines.join("\n") };
  };

  for (const timeout of ["1000", "abc"]) {
    const { code, out } = await stopWith(timeout);
    const drained = out.includes("All in-flight requests drained");
    const cut = out.includes("Clean-up took too long");
    check(
      `SHUTDOWN_TIMEOUT_MS=${timeout}: the stop waits for the open request, then exits 0`,
      drained && !cut && out.includes("[Shutdown] Bye.") && code === 0,
      `exit ${code}, drained ${drained}, cut ${cut}`
    );
  }

  console.log(failed ? `${failed} failed` : "all passed");
  process.exit(failed ? 1 : 0);
}
