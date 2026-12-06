// The usage a finished batch reports counts the output tokens of every answer. The final count
// read only `completion_tokens` (the Chat Completions name), so a /v1/responses batch, whose
// answers give `output_tokens`, ended with 0 output tokens and 0 reasoning tokens, although the
// progress counted during the run had them. In-process, no server: the route dispatch is a stub.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-batch-usage.mts
process.on("warning", () => {});

const { createFile } = await import("../../src/lib/db/files.ts");
const { createBatch, getBatch } = await import("../../src/lib/db/batches.ts");
const { dispatch } = await import("../../src/lib/batches/dispatch.ts");
const bp = await import("../../open-sse/services/batchProcessor.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

async function runBatch(endpoint: "/v1/responses" | "/v1/chat/completions", answer: unknown) {
  const lines = ["a", "b"]
    .map((id) =>
      JSON.stringify({ custom_id: id, method: "POST", url: endpoint, body: { model: "example" } })
    )
    .join("\n");
  const file = createFile({
    bytes: Buffer.byteLength(lines),
    filename: "input.jsonl",
    purpose: "batch",
    content: Buffer.from(lines),
  });
  dispatch.dispatchBatchApiRequest = async () =>
    new Response(JSON.stringify(answer), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  const batch = createBatch({
    endpoint,
    completionWindow: "24h",
    inputFileId: file.id,
    apiKeyId: null,
  });
  await bp.processPendingBatches();
  await bp.waitForAllBatches();
  bp.resetBatchProcessorState();
  return getBatch(batch.id);
}

const responses = await runBatch("/v1/responses", {
  object: "response",
  model: "example",
  output: [],
  usage: {
    input_tokens: 10,
    output_tokens: 7,
    total_tokens: 17,
    output_tokens_details: { reasoning_tokens: 3 },
  },
});
const ru = responses?.usage;
check(
  "a /v1/responses batch reports the output tokens of its answers",
  responses?.status === "completed" && ru?.input_tokens === 20 && ru?.output_tokens === 14,
  `${responses?.status}, in ${ru?.input_tokens}, out ${ru?.output_tokens}`
);
check(
  "and their reasoning tokens",
  ru?.output_tokens_details?.reasoning_tokens === 6,
  `reasoning ${ru?.output_tokens_details?.reasoning_tokens}`
);
check("and the total of both", ru?.total_tokens === 34, `total ${ru?.total_tokens}`);

const chat = await runBatch("/v1/chat/completions", {
  object: "chat.completion",
  model: "example",
  choices: [],
  usage: {
    prompt_tokens: 5,
    completion_tokens: 4,
    total_tokens: 9,
    completion_tokens_details: { reasoning_tokens: 1 },
  },
});
const cu = chat?.usage;
check(
  "a /v1/chat/completions batch counts as before",
  cu?.input_tokens === 10 &&
    cu?.output_tokens === 8 &&
    cu?.total_tokens === 18 &&
    cu?.output_tokens_details?.reasoning_tokens === 2,
  JSON.stringify(cu)
);

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
