// detectMalformedNonStream, Claude Messages shape: a body whose only block is a thinking block
// (no text, no signature) is a real answer, and an empty body with stop_reason "tool_use" (Claude
// Code's /model probe with max_tokens 1) is a legitimate empty stop. Neither may become a 502.
// A genuinely empty end_turn still trips the guard.
// Fake data only; no network.
//   sh tests/checks/run.sh check-handoff-stream-utils-diagnostics.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { detectMalformedNonStream } = await import("../../open-sse/utils/diagnostics.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const msg = (content: unknown[], stop_reason?: string) => ({
  type: "message",
  role: "assistant",
  content,
  ...(stop_reason ? { stop_reason } : {}),
});
const run = (body: unknown) => detectMalformedNonStream(body);

check(
  "thinking-only block, no text, no signature, end_turn: valid",
  run(msg([{ type: "thinking", thinking: "" }], "end_turn")) === null
);
check(
  "thinking-only block without a thinking field: valid",
  run(msg([{ type: "thinking" }], "max_tokens")) === null
);
check(
  "thinking with a signature: still valid",
  run(msg([{ type: "thinking", thinking: "", signature: "sig" }], "end_turn")) === null
);
check("content [] with stop_reason tool_use: valid", run(msg([], "tool_use")) === null);
check(
  "an empty text block with stop_reason tool_use: valid",
  run(msg([{ type: "text", text: "" }], "tool_use")) === null
);
check(
  "a real tool_use block: valid",
  run(msg([{ type: "tool_use", id: "toolu_1", name: "x", input: {} }], "tool_use")) === null
);

// Still caught.
check("content [] with end_turn: empty_choices", run(msg([], "end_turn")) === "empty_choices");
check(
  "an empty text block with end_turn: empty_choices",
  run(msg([{ type: "text", text: "" }], "end_turn")) === "empty_choices"
);
check(
  "only null entries with stop_sequence: empty_choices",
  run(msg([null], "stop_sequence")) === "empty_choices"
);
check(
  "a block of an unknown type with end_turn: empty_choices",
  run(msg([{ type: "image" }], "end_turn")) === "empty_choices"
);

process.stdout.write(failed ? `\n${failed} FAILED\n` : "\nall passed\n");
process.exit(failed ? 1 : 0);
