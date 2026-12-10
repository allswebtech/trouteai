// Two base-executor fixes:
//   - stripClaudeSystemPrefixBlocks keeps a client's own instructions when they share the system
//     block with the Claude Code sentinel (strip only the sentinel prefix), and still drops the
//     billing line and a bare sentinel block;
//   - a reactive retry re-serializes the body through the CLI fingerprint field order (the order
//     is itself a fingerprint), which is stable, so a retried send matches the first send instead
//     of dropping to client/JSON field order.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-stream-base-retry-sentinel.mts
import { stripClaudeSystemPrefixBlocks } from "../../open-sse/executors/base.ts";
import { applyFingerprint } from "../../open-sse/config/cliFingerprints.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const SENTINEL = "You are Claude Code, Anthropic's official CLI for Claude.";
type Block = Record<string, unknown>;

// ── sentinel handling ───────────────────────────────────────────────────────
{
  const blocks: Block[] = [{ type: "text", text: `${SENTINEL}\n\nAlways answer in French.` }];
  stripClaudeSystemPrefixBlocks(blocks, SENTINEL);
  check(
    "sentinel + instructions in one block: the instructions are kept",
    blocks.length === 1 && blocks[0].text === "Always answer in French.",
    JSON.stringify(blocks)
  );
}
{
  const blocks: Block[] = [{ type: "text", text: SENTINEL }];
  stripClaudeSystemPrefixBlocks(blocks, SENTINEL);
  check("a bare sentinel block is removed", blocks.length === 0, JSON.stringify(blocks));
}
{
  const blocks: Block[] = [
    { type: "text", text: "x-anthropic-billing-header: cc_version=1; cc_entrypoint=cli; cch=0;" },
    { type: "text", text: `${SENTINEL} Keep it short.` },
    { type: "text", text: "Upstream instructions." },
  ];
  stripClaudeSystemPrefixBlocks(blocks, SENTINEL);
  check(
    "billing removed; sentinel remainder and other blocks kept",
    blocks.length === 2 &&
      blocks[0].text === "Keep it short." &&
      blocks[1].text === "Upstream instructions.",
    JSON.stringify(blocks)
  );
  // The caller re-prepends a fresh billing + bare sentinel; the client's instructions survive.
  blocks.unshift({ type: "text", text: "x-anthropic-billing-header: ..." }, { type: "text", text: SENTINEL });
  check(
    "after re-prepend the client's instructions still ride in the system turn",
    blocks[1].text === SENTINEL && blocks[2].text === "Keep it short.",
    JSON.stringify(blocks.map((b) => b.text))
  );
}
{
  const blocks: Block[] = [{ type: "text", text: "plain upstream prompt" }, { foo: 1 }];
  stripClaudeSystemPrefixBlocks(blocks, SENTINEL);
  check(
    "non-prefix and non-text blocks are left untouched",
    blocks.length === 2 && blocks[0].text === "plain upstream prompt",
    JSON.stringify(blocks)
  );
}

// ── retry body field order (CLI fingerprint) ────────────────────────────────
{
  // Fields deliberately in a non-fingerprint order, as a client / translator may send them.
  const scrambled = { stream: true, max_tokens: 100, messages: [{ role: "user", content: "hi" }], model: "claude-3" };
  const fp = applyFingerprint("claude", {}, scrambled).bodyString;
  const pos = (k: string) => fp.indexOf(`"${k}"`);
  check(
    "fingerprint reorders body fields (model < messages < max_tokens < stream)",
    pos("model") >= 0 &&
      pos("model") < pos("messages") &&
      pos("messages") < pos("max_tokens") &&
      pos("max_tokens") < pos("stream"),
    fp
  );
  check(
    "fingerprint order differs from the client/JSON order",
    fp !== JSON.stringify(scrambled),
    fp
  );
  // The retry invariant: re-serializing an already-ordered body through the same fingerprint
  // yields identical bytes, so serializeRetryBody's output matches the first send.
  const reordered = JSON.parse(fp);
  const fp2 = applyFingerprint("claude", {}, reordered).bodyString;
  check("re-applying the fingerprint is stable (retry matches first send)", fp2 === fp, fp2);
}

if (failed > 0) {
  console.log(`FAIL  ${failed} base retry/sentinel check(s) failed`);
  process.exit(1);
}
console.log("PASS  check-stream-base-retry-sentinel");
