// A stop signal stops the webhook delivery worker (src/lib/gracefulShutdown.ts): the worker that
// polls while a delivery waits for its retry is cleared before the server says goodbye, the
// queued delivery stays in the database for the next start, and the stop still exits 0 in time.
// No delivery is attempted: the queued one is due an hour from now.
//   sh tests/checks/run.sh check-w2-shutdown-webhooks.mts
import { spawn } from "node:child_process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

process.on("warning", () => {});

if (process.env.SHUTDOWN_WEBHOOK_CHILD === "1") {
  // Tell the worker's poll timer apart from every other one by the module that makes it.
  const workerTimers = new Set<unknown>();
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const handle = realSetInterval(...args);
    if (/webhookQueue/.test(new Error().stack ?? "")) workerTimers.add(handle);
    return handle;
  }) as typeof setInterval;
  globalThis.clearInterval = ((handle?: Parameters<typeof clearInterval>[0]) => {
    if (handle !== undefined && workerTimers.delete(handle)) console.log("webhook-worker-cleared");
    return realClearInterval(handle);
  }) as typeof clearInterval;

  // A running server has the modules the stop uses loaded (as in check-w2-shutdown-timeout).
  // Loaded by the stop itself, on a busy computer they took the 3.5 s the stop has here.
  await Promise.all([
    import("../../src/lib/providers/connectionFollowUps.ts"),
    import("../../src/lib/spend/batchWriter.ts"),
    import("../../src/lib/logRotation.ts"),
    import("../../src/shared/utils/loggerResource.ts"),
    import("../../src/lib/usage/callLogs.ts"),
    import("../../src/lib/db/proxyTraffic.ts"),
  ]);
  const { createWebhook } = await import("../../src/lib/db/webhooks.ts");
  const { enqueueWebhookDeliveries } = await import(
    "../../src/lib/db/webhookDeliveries.ts"
  );
  const { startWebhookDeliveryWorker } = await import("../../src/lib/webhooks/webhookQueue.ts");
  const { initGracefulShutdown } = await import("../../src/lib/gracefulShutdown.ts");

  const webhook = createWebhook({ url: "https://hooks.example.com/never-called" });
  enqueueWebhookDeliveries(
    [{ webhookId: webhook.id, destinationFingerprint: "made-up" }],
    JSON.stringify({ event: "test", data: {} }),
    Date.now() + 3_600_000
  );
  initGracefulShutdown();
  startWebhookDeliveryWorker();
  // Give the first tick time to end, so the worker is the one a queued retry keeps polling.
  setTimeout(() => console.log(workerTimers.size === 1 ? "ready" : "no-worker"), 300);
  setInterval(() => {}, 1000);
} else {
  let failed = 0;
  const check = (name: string, ok: boolean, detail = "") => {
    if (!ok) failed++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  };
  const file = fileURLToPath(import.meta.url);

  const proc = spawn(process.execPath, [...process.execArgv, file], {
    env: { ...process.env, SHUTDOWN_WEBHOOK_CHILD: "1", SHUTDOWN_TIMEOUT_MS: "1000" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines: string[] = [];
  readline.createInterface({ input: proc.stdout! }).on("line", (line) => {
    lines.push(line);
    if (line === "ready" || line === "no-worker") proc.kill("SIGTERM");
  });
  readline.createInterface({ input: proc.stderr! }).on("line", (line) => lines.push(line));
  const bound = setTimeout(() => proc.kill("SIGKILL"), 30_000);
  const code = await new Promise<number | null>((resolve) => proc.on("exit", resolve));
  clearTimeout(bound);
  const out = lines.join("\n");
  const at = (s: string) => lines.findIndex((l) => l.includes(s));

  check("a queued retry keeps the delivery worker polling", lines.includes("ready"), out);
  check(
    "the stop clears the delivery worker before the server says goodbye",
    at("webhook-worker-cleared") >= 0 && at("webhook-worker-cleared") < at("[Shutdown] Bye."),
    out
  );
  check(
    "the stop ends in time with exit 0 and no worker warning",
    code === 0 &&
      !out.includes("Clean-up took too long") &&
      !out.includes("Webhook delivery worker could not finish"),
    `exit ${code}`
  );
  // The same data folder, opened after the child has closed it.
  const { getDueWebhookDeliveryIds } = await import("../../src/lib/db/webhookDeliveries.ts");
  const left = getDueWebhookDeliveryIds(Number.MAX_SAFE_INTEGER, 10).length;
  check("the queued delivery stays for the next start", left === 1, `${left} queued`);

  console.log(failed ? `${failed} failed` : "all passed");
  process.exit(failed ? 1 : 0);
}
