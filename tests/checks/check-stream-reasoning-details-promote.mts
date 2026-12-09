// copyOpenAICompatibleReasoningFields promotes an unsupported reasoning alias
// (reasoning_text / thinking / thought / reasoning_details[].text) into the client-readable
// reasoning_content. The promotion is blocked only by an existing reasoning_content, NOT by the
// `reasoning` string: some thinking models return BOTH `reasoning` and `reasoning_details[].text`,
// and gating on `reasoning` used to drop the readable trace for clients that read only
// reasoning_content. Fake data only; no network.
//   sh tests/checks/run.sh check-stream-reasoning-details-promote.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { copyOpenAICompatibleReasoningFields } = await import("../../open-sse/utils/reasoningFields.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

// The regression: source carries both `reasoning` and reasoning_details[].text.
{
  const source = {
    reasoning: "short summary",
    reasoning_details: [{ type: "reasoning.text", text: "the full chain of thought" }],
  };
  const target: Record<string, unknown> = {};
  copyOpenAICompatibleReasoningFields(source, target);
  check(
    "reasoning present no longer blocks details → reasoning_content set",
    target.reasoning_content === "the full chain of thought",
    String(target.reasoning_content)
  );
  check("the `reasoning` string is still copied", target.reasoning === "short summary");
}

// An existing reasoning_content DOES block the promotion (not overwritten).
{
  const source = {
    reasoning_content: "already readable",
    reasoning_details: [{ text: "other" }],
  };
  const target: Record<string, unknown> = {};
  copyOpenAICompatibleReasoningFields(source, target);
  check("existing reasoning_content wins", target.reasoning_content === "already readable");
}

// reasoning_details[].text alone (no `reasoning`) is still promoted (regression guard).
{
  const source = { reasoning_details: [{ text: "only details" }] };
  const target: Record<string, unknown> = {};
  copyOpenAICompatibleReasoningFields(source, target);
  check("details-only still promoted", target.reasoning_content === "only details");
}

// reasoning_text alias promoted when reasoning is also present.
{
  const source = { reasoning: "x", reasoning_text: "readable thinking" };
  const target: Record<string, unknown> = {};
  copyOpenAICompatibleReasoningFields(source, target);
  check("reasoning_text promoted past `reasoning`", target.reasoning_content === "readable thinking");
}

// Nothing readable → reasoning_content stays absent.
{
  const source = { reasoning: "summary only" };
  const target: Record<string, unknown> = {};
  copyOpenAICompatibleReasoningFields(source, target);
  check(
    "no unsupported alias → reasoning_content absent",
    target.reasoning_content === undefined && target.reasoning === "summary only"
  );
}

// details with .content (not .text) also promoted.
{
  const source = { reasoning: "s", reasoning_details: [{ content: "content form" }] };
  const target: Record<string, unknown> = {};
  copyOpenAICompatibleReasoningFields(source, target);
  check("details .content promoted", target.reasoning_content === "content form");
}

process.stdout.write(failed === 0 ? "PASS  all\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
