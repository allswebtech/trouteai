// A finished request leaves nothing of itself in memory through the short-lived detail kept
// for the dashboard (src/lib/usage/completedRequestDetails.ts). Its cleanup was a 120 s timer
// made while the request ran, and a timer keeps the async context it was made in: the request
// store of the framework, and through it the request with every chunk of its body. Under a
// coding tool's long requests (hundreds of kilobytes each) that held about 150 MB at
// concurrency 2 until the timers ran out.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-completed-detail-no-request-hold.mts
import { AsyncLocalStorage } from "node:async_hooks";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

process.on("warning", () => {});
setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

const {
  getCompletedDetails,
  getCompletedDetailsCacheStats,
  scheduleCompletedDetailCleanup,
  storeCompletedDetail,
  clearCompletedDetails,
} = await import("../../src/lib/usage/completedRequestDetails.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// The request: its store holds a large body, as the framework's request store holds the request.
const requestStore = new AsyncLocalStorage<{ body: Uint8Array }>();
let bodyRef: WeakRef<Uint8Array> | null = null;
await new Promise<void>((resolve) => {
  const body = new Uint8Array(8 * 1024 * 1024).fill(7);
  bodyRef = new WeakRef(body);
  requestStore.run({ body }, () => {
    // What usageHistory does when the request completes.
    const detail = { id: "req-1", model: "claude-sonnet-5-5", attemptGeneration: 1 };
    storeCompletedDetail(detail as never);
    scheduleCompletedDetailCleanup("req-1");
    setImmediate(resolve);
  });
});
for (let i = 0; i < 4; i++) {
  gc();
  await new Promise((r) => setImmediate(r));
}
check(
  "the request and its body are freed once it finished (the detail cleanup keeps no context)",
  bodyRef!.deref() === undefined,
  bodyRef!.deref() === undefined ? "freed" : "still held"
);

check(
  "the finished request detail stays readable for the dashboard right after",
  getCompletedDetails().has("req-1") && getCompletedDetailsCacheStats().entries === 1
);

// 120 s later the detail is gone, without waiting for a timer.
const realNow = Date.now;
Date.now = () => realNow() + 121_000;
try {
  check(
    "after its 120 s the detail is no longer listed",
    !getCompletedDetails().has("req-1") && getCompletedDetailsCacheStats().entries === 0,
    `entries ${getCompletedDetailsCacheStats().entries}`
  );
} finally {
  Date.now = realNow;
}

// A detail stored again (a retry of the same request) gets its full time again.
storeCompletedDetail({ id: "req-2", model: "m", attemptGeneration: 1 } as never);
scheduleCompletedDetailCleanup("req-2");
Date.now = () => realNow() + 100_000;
storeCompletedDetail({ id: "req-2", model: "m", attemptGeneration: 2 } as never);
scheduleCompletedDetailCleanup("req-2");
Date.now = () => realNow() + 150_000;
try {
  check(
    "a detail scheduled again counts its 120 s from the last schedule",
    getCompletedDetails().has("req-2")
  );
} finally {
  Date.now = realNow;
}
clearCompletedDetails();
check("clear empties the cache", getCompletedDetailsCacheStats().entries === 0);

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
