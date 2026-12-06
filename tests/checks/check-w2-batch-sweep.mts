// The batch poll removes uploaded batch files older than 30 days. It looked only at the 100
// oldest files of any purpose, so once 100 older files of another purpose were kept (files a
// client stores for itself), no expired batch upload was ever reached again and they stayed in
// the database for good. In-process, no server.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-batch-sweep.mts
process.on("warning", () => {});

const { createFile, getFile } = await import("../../src/lib/db/files.ts");
const { getDbInstance } = await import("../../src/lib/db/core.ts");
const bp = await import("../../open-sse/services/batchProcessor.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const db = getDbInstance();
const DAY = 86400;
const now = Math.floor(Date.now() / 1000);
const age = (id: string, days: number) =>
  db.prepare("UPDATE files SET created_at = ? WHERE id = ?").run(now - days * DAY, id);
const make = (purpose: string, days: number) => {
  const content = Buffer.from("{}");
  const f = createFile({ bytes: content.length, filename: `${purpose}.jsonl`, purpose, content });
  age(f.id, days);
  return f.id;
};

const kept: string[] = [];
for (let i = 0; i < 120; i++) kept.push(make("user_data", 60));
const oldBatch = make("batch", 40);
const newBatch = make("batch", 1);

await bp.processPendingBatches();

check("an uploaded batch file older than 30 days is removed", getFile(oldBatch) === null);
check("a batch file of yesterday stays", getFile(newBatch) !== null);
check(
  "files of another purpose stay",
  kept.every((id) => getFile(id) !== null),
  `${kept.filter((id) => getFile(id) !== null).length} of ${kept.length}`
);

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
