// The way back of an answer whose first attempt Kiro refused after thinking: the client got
// [thinking unsigned (the refused attempt), thinking signed (the answer's own), text] in one
// message and sends it back in the next request. Kiro must get the signed thinking with its
// signature, never the unsigned one (an unsigned or changed block gets 400
// THINKING_SIGNATURE_INVALID). Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-kiro-thinking-back.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { initTranslators, translateRequest } = await import("../../open-sse/translator/index.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const request = (blocks: unknown[]) => ({
  model: "claude-sonnet-5",
  max_tokens: 100,
  stream: true,
  messages: [
    { role: "user", content: "q1" },
    { role: "assistant", content: blocks },
    { role: "user", content: "q2" },
  ],
});
// What the Kiro request's history holds for the assistant turn.
const sentBack = (blocks: unknown[]) => {
  const out = translateRequest(
    "claude",
    "kiro",
    "claude-sonnet-5",
    request(blocks),
    true,
    { accessToken: "x", providerSpecificData: {} },
    "kiro"
  ) as any;
  const answers = out.conversationState.history
    .map((h: any) => h.assistantResponseMessage)
    .filter(Boolean);
  return JSON.stringify(
    answers.map((m: any) => ({ content: m.content, reasoningContent: m.reasoningContent ?? null }))
  );
};

const both = sentBack([
  { type: "thinking", thinking: "A", signature: "" },
  { type: "thinking", thinking: "B", signature: "SIGB" },
  { type: "text", text: "answer" },
]);
check(
  "[thinking A unsigned, thinking B signed, text]: Kiro gets B with its signature, never A",
  both ===
    JSON.stringify([
      { content: "answer", reasoningContent: { reasoningText: { text: "B", signature: "SIGB" } } },
    ]),
  both
);
const unsigned = sentBack([
  { type: "thinking", thinking: "A", signature: "" },
  { type: "text", text: "answer" },
]);
check(
  "[thinking A unsigned, text]: no thinking goes back",
  unsigned === JSON.stringify([{ content: "answer", reasoningContent: null }]),
  unsigned
);
const unsignedBoth = sentBack([
  { type: "thinking", thinking: "A", signature: "" },
  { type: "thinking", thinking: "B", signature: "" },
  { type: "text", text: "answer" },
]);
check(
  "[thinking A unsigned, thinking B unsigned, text]: no thinking goes back",
  unsignedBoth === JSON.stringify([{ content: "answer", reasoningContent: null }]),
  unsignedBoth
);

if (failed) process.exitCode = 1;
