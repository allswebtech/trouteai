// Check that a Claude model with a native 1M window is seen as native whether its id is written
// with a dot (claude-opus-5.5, the spelling of the Bedrock aliases and the Kiro table) or a dash
// (claude-opus-5-5). A Claude Code compatible provider with context1m on adds the long-context
// beta only for a model that is not native (open-sse/executors/base.ts). Run from the
// repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-native-1m-dots.mts
import { modelHasNativeContext1m } from "../../open-sse/config/claudeCodeCompatibleIdentity.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

for (const id of ["claude-opus-5.5", "claude-fable-5.1", "claude-fable-5.2", "claude-haiku-5.5"]) {
  check(`${id} has a native 1M window`, modelHasNativeContext1m(id));
}

// What worked before stays the same.
for (const id of [
  "claude-opus-5",
  "claude-opus-5-5",
  "claude-fable-5-1",
  "claude-fable-5-2",
  "claude-haiku-5-5",
  "claude-opus-5-5-20261101",
  "Claude-Opus-5-5",
]) {
  check(`${id} still has a native 1M window`, modelHasNativeContext1m(id));
}
for (const id of [
  "claude-sonnet-4-6",
  "claude-sonnet-4.6",
  "claude-opus-4-8",
  "claude-opus-4.8",
  "claude-sonnet-4.5",
  "claude-haiku-4.5",
  "claude-sonnet-5-5",
  "claude-sonnet-5.5",
  "",
  null,
  undefined,
]) {
  check(`${String(id) || "(empty)"} has no native 1M window`, !modelHasNativeContext1m(id));
}

// A dotted id gets the same answer as its dashed form.
const pairs: Array<[string, string]> = [
  ["claude-opus-5.5", "claude-opus-5-5"],
  ["claude-sonnet-5.5", "claude-sonnet-5-5"],
  ["claude-fable-5.1", "claude-fable-5-1"],
  ["claude-fable-5.2", "claude-fable-5-2"],
  ["claude-haiku-5.5", "claude-haiku-5-5"],
  ["claude-opus-4.8", "claude-opus-4-8"],
  ["claude-sonnet-4.6", "claude-sonnet-4-6"],
];
const differ = pairs.filter(
  ([dot, dash]) => modelHasNativeContext1m(dot) !== modelHasNativeContext1m(dash)
);
check(
  "every dotted id gets the answer of its dashed form",
  differ.length === 0,
  differ.map(([dot]) => dot).join(", ")
);

process.exit(failed ? 1 : 0);
