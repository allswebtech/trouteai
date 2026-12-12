// The semantic cache prune job (src/lib/jobs/semanticCachePruneJob.ts) costs nothing while the
// server is idle: its first run and its timer wait for the next request, and they run at once on
// a busy server. Interval 0 switches it off; a failing prune never throws; stop cancels a parked run.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-semantic-prune-idle.mts
process.on("warning", () => {});
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const { startSemanticCachePruneJob, stopSemanticCachePruneJob } =
  await import("../../src/lib/jobs/semanticCachePruneJob.ts");

let calls = 0;
const prune = async () => {
  calls++;
  return { expiredDeleted: 0, capDeleted: 0 };
};
const paused = () => globalThis.__trouteaiIdleJobs?.paused.size ?? 0;

// Off: interval 0.
process.env.TROUTEAI_SEMANTIC_CACHE_PRUNE_INTERVAL_MS = "0";
check("interval 0: the job does not start", startSemanticCachePruneJob(prune) === false);
await sleep(1200);
check("interval 0: nothing pruned", calls === 0, `calls=${calls}`);
delete process.env.TROUTEAI_SEMANTIC_CACHE_PRUNE_INTERVAL_MS;

// Busy server: a request in flight.
globalThis.__trouteaiActivity = { lastRequestAt: Date.now(), inFlight: 1 };
check("busy: the job starts", startSemanticCachePruneJob(prune) === true);
check("busy: a second start keeps the one job", startSemanticCachePruneJob(prune) === true);
await sleep(1200);
check("busy: the first prune runs after a second", calls === 1, `calls=${calls}`);
stopSemanticCachePruneJob();

// Idle server: no request for an hour, nothing in flight.
calls = 0;
globalThis.__trouteaiActivity = { lastRequestAt: Date.now() - 3_600_000, inFlight: 0 };
const pausedBefore = paused();
startSemanticCachePruneJob(prune);
await sleep(1200);
check("idle: no prune while idle", calls === 0, `calls=${calls}`);
check("idle: the first run waits for the next request", paused() === pausedBefore + 1);
// The next request wakes the parked run (run-next.mjs calls wake on each request).
globalThis.__trouteaiActivity.lastRequestAt = Date.now();
globalThis.__trouteaiActivity.inFlight = 1;
globalThis.__trouteaiActivity.wake?.();
await sleep(50);
check("idle: the next request runs the parked prune", calls === 1, `calls=${calls}`);
stopSemanticCachePruneJob();

// Stop cancels a parked run.
calls = 0;
globalThis.__trouteaiActivity = { lastRequestAt: Date.now() - 3_600_000, inFlight: 0 };
startSemanticCachePruneJob(prune);
await sleep(1200);
const parked = paused();
stopSemanticCachePruneJob();
check("stop: the parked run is forgotten", paused() === parked - 1, `${parked} -> ${paused()}`);
globalThis.__trouteaiActivity.inFlight = 1;
globalThis.__trouteaiActivity.wake?.();
await sleep(50);
check("stop: a request after stop runs nothing", calls === 0, `calls=${calls}`);

// A failing prune is logged, never thrown.
const errors: unknown[] = [];
const originalError = console.error;
console.error = (...args: unknown[]) => void errors.push(args);
let unhandled = 0;
process.on("unhandledRejection", () => void unhandled++);
globalThis.__trouteaiActivity = { lastRequestAt: Date.now(), inFlight: 1 };
startSemanticCachePruneJob(async () => {
  throw new Error("database is locked");
});
await sleep(1200);
console.error = originalError;
stopSemanticCachePruneJob();
check("failure: logged once", errors.length === 1, `errors=${errors.length}`);
check("failure: no unhandled rejection", unhandled === 0);

console.log(failed === 0 ? "ALL PASS" : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
