// A batch item that gets a 429 waits the Retry-After the answer gives, inside the item's retry
// window. setTimeout treats a delay above 2^31-1 ms (about 24.8 days) as 1 ms, so a provider
// that asked for a longer wait got the item retried at once, up to 200 times in a row. The wait
// now ends where the item's retry window ends. In-process, no server: the route dispatch is a
// stub, and the retry window is set to 2.5 s for the check.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-batch-retry.mts
process.on("warning", () => {});
process.env.BATCH_RETRY_DURATION_MS = "2500";

const { createFile } = await import("../../src/lib/db/files.ts");
const { createBatch, getBatch } = await import("../../src/lib/db/batches.ts");
const { dispatch } = await import("../../src/lib/batches/dispatch.ts");
const bp = await import("../../open-sse/services/batchProcessor.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function startBatchWith(retryAfter: string) {
  const line = JSON.stringify({
    custom_id: "one",
    method: "POST",
    url: "/v1/chat/completions",
    body: { model: "example-model", messages: [{ role: "user", content: "hello" }] },
  });
  const file = createFile({
    bytes: Buffer.byteLength(line),
    filename: "input.jsonl",
    purpose: "batch",
    content: Buffer.from(line),
  });
  let calls = 0;
  dispatch.dispatchBatchApiRequest = async () => {
    calls++;
    return new Response(JSON.stringify({ error: { message: "busy" } }), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": retryAfter },
    });
  };
  const batch = createBatch({
    endpoint: "/v1/chat/completions",
    completionWindow: "24h",
    inputFileId: file.id,
    apiKeyId: null,
  });
  return { batch, calls: () => calls };
}

// 3 000 000 s is about 34.7 days: past the timer's range.
const far = startBatchWith("3000000");
await bp.processPendingBatches();
await wait(1500);
check(
  "a Retry-After past the timer range is not a retry at once",
  far.calls() === 1,
  `${far.calls()} calls in 1.5 s`
);
await Promise.race([bp.waitForAllBatches(), wait(4000)]);
const farDone = getBatch(far.batch.id);
check(
  "the wait ends with the retry window and the item is recorded as failed",
  farDone?.status === "completed" && farDone?.requestCountsFailed === 1 && far.calls() === 2,
  `${farDone?.status}, ${farDone?.requestCountsFailed} failed, ${far.calls()} calls`
);

// A short Retry-After is still waited out and then retried, as before.
const near = startBatchWith("1");
await bp.processPendingBatches();
await wait(400);
const before = near.calls();
await wait(1000);
const after = near.calls();
check(
  "a Retry-After of 1 s waits, then retries",
  before === 1 && after === 2,
  `${before} then ${after}`
);

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
