// A batch item that gets a 429 waits the Retry-After of the answer. A negative value is not a
// valid Retry-After (it is a count of seconds from now), but it was taken as a wait of -1 s:
// the item was retried at once, up to 200 times in a row, against a provider that had just
// refused it. A negative value now counts as no Retry-After, so the backoff applies. In-process,
// no server: the route dispatch is a stub, and the retry window is set to 2.5 s for the check.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-batch-negative-wait.mts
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
    headers: { "content-type": "application/json", "retry-after": "-1" },
  });
};
const batch = createBatch({
  endpoint: "/v1/chat/completions",
  completionWindow: "24h",
  inputFileId: file.id,
  apiKeyId: null,
});

await bp.processPendingBatches();
await wait(1500);
check("a negative Retry-After is not a retry at once", calls === 1, `${calls} calls in 1.5 s`);
await Promise.race([bp.waitForAllBatches(), wait(4000)]);
const done = getBatch(batch.id);
check(
  "the backoff waits until the retry window ends and the item is recorded as failed",
  done?.status === "completed" && done?.requestCountsFailed === 1 && calls === 2,
  `${done?.status}, ${done?.requestCountsFailed} failed, ${calls} calls`
);

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
