// Cancelling a batch stops its provider calls. An item that got a 429 kept retrying (for up to
// the 24-hour retry window) after the batch was cancelled, and because one batch runs at a time
// by default, every batch created after it waited as long. The retry loop now stops when the
// batch is cancelled. In-process, no server: the route dispatch is a stub.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-batch-cancel.mts
process.on("warning", () => {});

const { createFile } = await import("../../src/lib/db/files.ts");
const { createBatch, getBatch, updateBatch } = await import("../../src/lib/db/batches.ts");
const { dispatch } = await import("../../src/lib/batches/dispatch.ts");
const bp = await import("../../open-sse/services/batchProcessor.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const calls: Record<string, number> = {};
dispatch.dispatchBatchApiRequest = async ({ body }) => {
  const model = String(body.model);
  calls[model] = (calls[model] ?? 0) + 1;
  if (model === "busy-model") {
    return new Response(JSON.stringify({ error: { message: "busy" } }), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "1" },
    });
  }
  return new Response(JSON.stringify({ object: "chat.completion", model, choices: [] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};

function newBatch(model: string) {
  const line = JSON.stringify({
    custom_id: model,
    method: "POST",
    url: "/v1/chat/completions",
    body: { model, messages: [{ role: "user", content: "hello" }] },
  });
  const file = createFile({
    bytes: Buffer.byteLength(line),
    filename: "input.jsonl",
    purpose: "batch",
    content: Buffer.from(line),
  });
  return createBatch({
    endpoint: "/v1/chat/completions",
    completionWindow: "24h",
    inputFileId: file.id,
    apiKeyId: null,
  });
}

const busy = newBatch("busy-model");
await bp.processPendingBatches();
await wait(400);
// What the cancel route does: mark it cancelling; the next poll marks it cancelled.
updateBatch(busy.id, { status: "cancelling" });
await bp.processPendingBatches();
const atCancel = calls["busy-model"] ?? 0;
await wait(2600);
const later = calls["busy-model"] ?? 0;
check(
  "no provider call after the batch is cancelled",
  atCancel === 1 && later === 1,
  `${atCancel} at cancel, ${later} 2.6 s later`
);
check(
  "the batch stays cancelled",
  getBatch(busy.id)?.status === "cancelled",
  getBatch(busy.id)?.status
);

const next = newBatch("free-model");
await bp.processPendingBatches();
await Promise.race([bp.waitForAllBatches(), wait(2000)]);
check(
  "a batch created after the cancel runs",
  getBatch(next.id)?.status === "completed" && calls["free-model"] === 1,
  `${getBatch(next.id)?.status}, ${calls["free-model"] ?? 0} calls`
);

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
