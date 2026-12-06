// The combo metrics drop a combo unused for an hour on a sweep every five minutes. Resetting all
// metrics (DELETE /api/combos/metrics) empties them and must leave that sweep running: before,
// the reset stopped it for good, so metrics older than an hour were never dropped again until a
// restart. In-process; the sweep's timer is caught when the module sets it.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-metrics-sweep.mts

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// Catch the sweep's interval and every clearInterval before the module sets its timer.
type Tick = () => void;
let sweep: { tick: Tick; handle: unknown } | null = null;
const cleared = new Set<unknown>();
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
globalThis.setInterval = ((fn: Tick, ms?: number, ...rest: unknown[]) => {
  const handle = realSetInterval(fn, ms, ...rest);
  if (fn?.name === "combo-metrics-sweep") sweep = { tick: fn, handle };
  return handle;
}) as typeof setInterval;
globalThis.clearInterval = ((handle: unknown) => {
  cleared.add(handle);
  return realClearInterval(handle as never);
}) as typeof clearInterval;

const metrics = await import("../../open-sse/services/comboMetrics.ts");

const record = (name: string) =>
  metrics.recordComboRequest(name, "kiro/claude-opus-5.5", {
    success: true,
    latencyMs: 10,
    strategy: "round-robin",
  });
// Runs the sweep as if the clock were `aheadMs` later.
const sweepAt = (aheadMs: number) => {
  const realNow = Date.now;
  Date.now = () => realNow() + aheadMs;
  try {
    sweep?.tick();
  } finally {
    Date.now = realNow;
  }
};
const HOUR = 60 * 60 * 1000;

const found = sweep as { tick: Tick; handle: unknown } | null;
check("the sweep timer is set when the module loads", found !== null);

record("shop");
sweepAt(2 * HOUR);
check(
  "the sweep drops a combo unused for more than an hour",
  metrics.getComboMetrics("shop") === null
);

record("alpha");
record("bravo");
metrics.resetAllComboMetrics();
check(
  "a reset empties every combo's metrics",
  metrics.getComboMetrics("alpha") === null && metrics.getComboMetrics("bravo") === null
);
check(
  "a reset leaves the sweep timer running",
  found !== null && !cleared.has(found.handle),
  found !== null && cleared.has(found.handle) ? "its interval was cleared" : "still set"
);

if (found) realClearInterval(found.handle as never);
console.log(failed === 0 ? "all passed" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
