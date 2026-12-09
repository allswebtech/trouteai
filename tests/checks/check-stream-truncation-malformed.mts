// A legitimate truncation — the model hit the output cap before emitting content — is a
// real, if empty, completion, not a broken 200 stream. detectMalformedNonStream no longer
// flags an empty Claude message with stop_reason "max_tokens"/"length", nor an empty
// OpenAI choice with finish_reason "length". A genuinely empty end_turn still trips it.
// Fake data only; no network.
//   sh tests/checks/run.sh check-stream-truncation-malformed.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { detectMalformedNonStream } = await import("../../open-sse/utils/diagnostics.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

// ── Claude Messages shape ──
check(
  "claude empty + max_tokens → valid (null)",
  detectMalformedNonStream({
    type: "message",
    content: [{ type: "text", text: "" }],
    stop_reason: "max_tokens",
  }) === null
);
check(
  "claude empty + length → valid (null)",
  detectMalformedNonStream({ type: "message", content: [], stop_reason: "length" }) === null
);
check(
  "claude (empty response) sentinel + max_tokens → valid",
  detectMalformedNonStream({
    type: "message",
    content: [{ type: "text", text: "(empty response)" }],
    stop_reason: "max_tokens",
  }) === null
);
check(
  "claude empty + end_turn → still malformed",
  detectMalformedNonStream({ type: "message", content: [], stop_reason: "end_turn" }) ===
    "empty_choices"
);
check(
  "claude with real text → valid",
  detectMalformedNonStream({
    type: "message",
    content: [{ type: "text", text: "hi" }],
    stop_reason: "max_tokens",
  }) === null
);

// ── Chat Completions shape ──
check(
  "openai empty + finish_reason length → valid",
  detectMalformedNonStream({
    choices: [{ message: { content: "" }, finish_reason: "length" }],
  }) === null
);
check(
  "openai empty + finish_reason stop → still malformed",
  detectMalformedNonStream({
    choices: [{ message: { content: "" }, finish_reason: "stop" }],
  }) === "empty_choices"
);
check(
  "openai real content → valid",
  detectMalformedNonStream({
    choices: [{ message: { content: "hi" }, finish_reason: "length" }],
  }) === null
);

process.stdout.write(failed === 0 ? "PASS  all\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
