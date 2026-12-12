// DELETE /v1/batches/delete-completed with an API key. The route removed the completed batches
// (and their files) of every key, so one client could wipe the batches and outputs of another.
// A key may remove only what it may remove one by one: its own batches (a batch of no key is
// nobody's to remove but the dashboard's); the dashboard keeps removing them all. In-process,
// no server.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-batch-delete-scope.mts
import { randomUUID } from "node:crypto";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

process.env.JWT_SECRET = "made-up-" + randomUUID();
process.env.API_KEY_SECRET ||= "made-up-" + "check-secret-" + randomUUID();

const { createApiKey } = await import("../../src/lib/db/apiKeys.ts");
const { createFile, getFile } = await import("../../src/lib/db/files.ts");
const { createBatch, getBatch } = await import("../../src/lib/db/batches.ts");
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");
const { DELETE } = await import("../../src/app/api/v1/batches/delete-completed/route.ts");

const alpha = (await createApiKey("w2-alpha", "made-up-machine-0001")) as {
  id: string;
  key: string;
};
const beta = (await createApiKey("w2-beta", "made-up-machine-0002")) as { id: string; key: string };

function batchOf(apiKeyId: string | null, status: "completed" | "in_progress") {
  const file = createFile({
    bytes: 2,
    filename: "in.jsonl",
    purpose: "batch",
    content: Buffer.from("{}"),
    mimeType: "application/jsonl",
    apiKeyId,
  });
  const batch = createBatch({
    endpoint: "/v1/chat/completions",
    completionWindow: "24h",
    inputFileId: file.id,
    apiKeyId,
    status,
  } as never);
  return { batch: batch.id, file: file.id };
}

const alphaDone = batchOf(alpha.id, "completed");
const betaDone = batchOf(beta.id, "completed");
const betaRunning = batchOf(beta.id, "in_progress");
const noKeyDone = batchOf(null, "completed");

async function callDelete(headers: Record<string, string>) {
  const res = await DELETE(
    new Request("http://localhost/v1/batches/delete-completed", { method: "DELETE", headers })
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

let res = await callDelete({ authorization: `Bearer ${alpha.key}` });
check("a key may call it", res.status === 200, String(res.status));
check("its own completed batch is removed", getBatch(alphaDone.batch) === null);
check("its own batch file is removed", getFile(alphaDone.file) === null);
check("a completed batch of no key stays, as one by one", getBatch(noKeyDone.batch) !== null);
check("a completed batch of another key stays", getBatch(betaDone.batch) !== null);
check("the file of another key stays", getFile(betaDone.file) !== null);
check("a running batch of another key stays", getBatch(betaRunning.batch) !== null);
check(
  "the answer counts only what this key removed",
  res.body.deletedBatches === 1 && res.body.deletedFiles === 1,
  JSON.stringify(res.body)
);

res = await callDelete({ cookie: `auth_token=${await signDashboardSession()}` });
check("the dashboard may call it", res.status === 200, String(res.status));
check(
  "the dashboard removes the completed batches of every key",
  getBatch(betaDone.batch) === null && getBatch(noKeyDone.batch) === null
);
check("the dashboard leaves running batches", getBatch(betaRunning.batch) !== null);
check(
  "the dashboard answer is unchanged in shape",
  res.body.deleted === true && res.body.deletedBatches === 2 && res.body.deletedFiles === 2,
  JSON.stringify(res.body)
);

res = await callDelete({});
check("no key and no session is refused", res.status === 401, String(res.status));

process.exit(failed > 0 ? 1 : 0);
