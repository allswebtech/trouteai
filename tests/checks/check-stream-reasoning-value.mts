// A streamed OpenAI-compatible chunk that carries only a reasoning delta — including a
// bare `delta.reasoning` string, not just `reasoning_content`/`reasoning_text` — counts
// as real output, so a reasoning-only combo target is not judged an empty completion.
// Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-stream-reasoning-value.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { isKnownNonClaudeStreamPayload } = await import("../../open-sse/utils/streamHelpers.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

check(
  "bare delta.reasoning is stream value",
  isKnownNonClaudeStreamPayload({ choices: [{ delta: { reasoning: "thinking…" } }] }) === true
);
check(
  "delta.reasoning_content is stream value",
  isKnownNonClaudeStreamPayload({ choices: [{ delta: { reasoning_content: "x" } }] }) === true
);
check(
  "delta.reasoning_text is stream value",
  isKnownNonClaudeStreamPayload({ choices: [{ delta: { reasoning_text: "x" } }] }) === true
);
check(
  "content delta still counts",
  isKnownNonClaudeStreamPayload({ choices: [{ delta: { content: "hi" } }] }) === true
);
check(
  "tool_calls delta still counts",
  isKnownNonClaudeStreamPayload({ choices: [{ delta: { tool_calls: [{ index: 0 }] } }] }) === true
);
check(
  "empty delta is not stream value",
  isKnownNonClaudeStreamPayload({ choices: [{ delta: {} }] }) === false
);
check(
  "empty-string reasoning is not stream value",
  isKnownNonClaudeStreamPayload({ choices: [{ delta: { reasoning: "" } }] }) === false
);

process.stdout.write(failed === 0 ? "PASS  all\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
