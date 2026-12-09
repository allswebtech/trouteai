// Thought signatures on a connection that serves Claude and Gemini (Antigravity): the signature
// namespace scoped by model family keeps a Claude signature from being replayed to Gemini or the
// other way round ("Corrupted thought signature"), while one family keeps finding its own.
// Unknown models and an empty namespace keep the key they had.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-signature-family.mts
process.on("warning", () => {});
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

const store = await import("../../open-sse/services/geminiThoughtSignatureStore.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const fam = store.getThoughtSignatureModelFamily;
check(
  "Claude models",
  fam("claude-sonnet-4-5-thinking") === "claude" && fam("antigravity/Claude-Opus-4") === "claude"
);
check(
  "Gemini models",
  fam("gemini-3-pro-high") === "gemini" && fam("models/Gemini-2.5-flash") === "gemini"
);
check(
  "unknown and odd values",
  fam("gpt-oss-120b") === null && fam("") === null && fam(undefined) === null && fam(42) === null
);

const scope = store.scopeGeminiThoughtSignatureNamespace;
check(
  "a family scopes the namespace",
  scope("conn-1", "claude-sonnet-4-5") === "conn-1:claude" &&
    scope("conn-1", "gemini-3-pro") === "conn-1:gemini"
);
check("an unknown model keeps the namespace", scope("conn-1", "gpt-oss-120b") === "conn-1");
check(
  "an empty namespace stays empty",
  scope(null, "claude-x") === null &&
    scope(undefined, "gemini-x") === undefined &&
    scope("", "gemini-x") === ""
);

// Store under one family, look up from both.
store.clearGeminiThoughtSignatures();
const key = (model: string) =>
  store.buildGeminiThoughtSignatureKey(scope("conn-1", model), "call_1");
store.storeGeminiThoughtSignature(key("claude-sonnet-4-5"), "CLAUDE_SIGNATURE_VALUE_1234567890");
check(
  "the same family finds its signature",
  store.getGeminiThoughtSignature(key("claude-opus-4")) === "CLAUDE_SIGNATURE_VALUE_1234567890"
);
check(
  "the other family does not get it",
  store.getGeminiThoughtSignature(key("gemini-3-pro")) == null
);
check("two families give two keys for one call id", key("claude-x") !== key("gemini-x"));
check(
  "an unknown model keeps the legacy key",
  key("gpt-oss") === store.buildGeminiThoughtSignatureKey("conn-1", "call_1")
);
store.clearGeminiThoughtSignatures();

process.stdout.write(failed ? `\n${failed} check(s) FAILED\n` : "\nAll checks passed\n");
process.exit(failed ? 1 : 0);
