// The in-memory Gemini thought-signature cache evicts the least recently used entry: a signature
// read on every turn of a long tool loop stays while a burst of newer ones pushes older unused
// ones out. A signature stored again also counts as new. The SQLite copy is removed in this check
// so only the memory tier answers.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-signature-lru.mts
process.on("warning", () => {});

const store = await import("../../open-sse/services/geminiThoughtSignatureStore.ts");
const { getDbInstance } = await import("../../src/lib/db/core.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const db = getDbInstance();
const dropPersisted = () =>
  db.prepare("DELETE FROM key_value WHERE namespace = 'gemini_thought_signatures'").run();

const MAX = 1000;
store.storeGeminiThoughtSignature("hot", "sig-hot");
store.storeGeminiThoughtSignature("cold", "sig-cold");
for (let i = 0; i < MAX - 2; i++) store.storeGeminiThoughtSignature(`filler-${i}`, `sig-${i}`);
dropPersisted();
check("hot is in memory", store.getGeminiThoughtSignature("hot") === "sig-hot");
for (let i = 0; i < 5; i++) store.storeGeminiThoughtSignature(`burst-${i}`, `sig-b${i}`);
dropPersisted();
check(
  "a signature in use survives a burst of newer ones",
  store.getGeminiThoughtSignature("hot") === "sig-hot"
);
check("the oldest unused one is evicted", store.getGeminiThoughtSignature("cold") === null);
check("the newest burst entry is there", store.getGeminiThoughtSignature("burst-4") === "sig-b4");

// Stored again = newest.
store.storeGeminiThoughtSignature("filler-0", "sig-again");
for (let i = 0; i < 20; i++) store.storeGeminiThoughtSignature(`burst2-${i}`, `x${i}`);
dropPersisted();
check(
  "a key stored again is not evicted as old",
  store.getGeminiThoughtSignature("filler-0") === "sig-again"
);
check("an old untouched filler is evicted", store.getGeminiThoughtSignature("filler-5") === null);

// Persistence still answers when memory does not have it.
store.storeGeminiThoughtSignature("persisted", "sig-p");
check("a stored signature is read back", store.getGeminiThoughtSignature("persisted") === "sig-p");

console.log(failed === 0 ? "PASS  check-cache-signature-lru" : `FAIL  ${failed} case(s)`);
process.exit(failed === 0 ? 0 : 1);
