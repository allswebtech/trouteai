// A refusal is never kept for idempotency replay (isReplayableAnswer): the replay key does not
// name the account, so a stored refusal would answer every next account of a combo without
// asking it. Normal answers, tool calls and answers cut at max_tokens are kept and still replay.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-idempotency-refusal.mts
process.on("warning", () => {});

const { checkIdempotencyCache, isReplayableAnswer } =
  await import("../../open-sse/handlers/chatCore/idempotency.ts");
const layer = await import("../../src/lib/idempotencyLayer.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const claudeRefusal = {
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "m",
  content: [],
  stop_reason: "refusal",
  stop_details: { type: "refusal", category: null, explanation: "Not allowed." },
  usage: { input_tokens: 10, output_tokens: 0 },
};
const chatRefusal = {
  id: "chatcmpl-1",
  object: "chat.completion",
  choices: [
    { index: 0, message: { role: "assistant", content: null }, finish_reason: "content_filter" },
  ],
};
const responsesRefusal = {
  id: "resp_1",
  object: "response",
  status: "incomplete",
  incomplete_details: { reason: "content_filter" },
  output: [],
};
for (const [name, body] of [
  ["Claude stop_reason refusal", claudeRefusal],
  ["Chat finish_reason content_filter", chatRefusal],
  ["Responses incomplete for content_filter", responsesRefusal],
] as const) {
  check(`${name}: not replayable`, isReplayableAnswer(body) === false);
}

const claudeAnswer = {
  id: "msg_2",
  type: "message",
  role: "assistant",
  model: "m",
  content: [{ type: "text", text: "Here is the plan for the release, step by step." }],
  stop_reason: "end_turn",
  usage: { input_tokens: 10, output_tokens: 12 },
};
const chatAnswer = {
  id: "chatcmpl-2",
  object: "chat.completion",
  choices: [{ index: 0, message: { role: "assistant", content: "Four." }, finish_reason: "stop" }],
};
const toolAnswer = {
  id: "msg_3",
  type: "message",
  role: "assistant",
  model: "m",
  content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/a" } }],
  stop_reason: "tool_use",
};
const maxTokensAnswer = {
  id: "chatcmpl-3",
  object: "chat.completion",
  choices: [
    { index: 0, message: { role: "assistant", content: "1 2 3 4 5 6" }, finish_reason: "length" },
  ],
};
const responsesMaxTokens = {
  id: "resp_2",
  object: "response",
  status: "incomplete",
  incomplete_details: { reason: "max_output_tokens" },
  output: [{ type: "message", content: [{ type: "output_text", text: "1 2 3" }] }],
};
for (const [name, body] of [
  ["a normal Claude message", claudeAnswer],
  ["a Chat answer", chatAnswer],
  ["a tool-call answer", toolAnswer],
  ["a Chat answer cut at max_tokens", maxTokensAnswer],
  ["a Responses answer incomplete for max_output_tokens", responsesMaxTokens],
] as const) {
  check(`${name}: replayable`, isReplayableAnswer(body) === true);
}

// The save rule of the non-streaming path: kept only when replayable. A normal answer replays,
// a refusal under another key does not.
{
  layer.clearIdempotency();
  const body = { model: "m", messages: [{ role: "user", content: "hi" }] };
  const ask = (key: string) =>
    checkIdempotencyCache({
      clientRawRequest: { headers: { "idempotency-key": key } },
      provider: "p",
      model: "m",
      body,
      effectiveServiceTier: null,
      startTime: Date.now(),
      log: null,
      apiKeyId: "A",
    });
  const save = (key: string | null, answer: unknown) => {
    if (isReplayableAnswer(answer)) layer.saveIdempotency(key, answer, 200);
  };
  const good = await ask("idem-good");
  save(good.idempotencyKey, claudeAnswer);
  const refused = await ask("idem-refused");
  save(refused.idempotencyKey, claudeRefusal);
  const goodAgain = await ask("idem-good");
  const refusedAgain = await ask("idem-refused");
  const replayed = goodAgain.hit ? await goodAgain.hit.response.json() : null;
  check(
    "a saved normal answer replays through checkIdempotencyCache",
    goodAgain.hit !== null &&
      goodAgain.hit.response.headers.get("X-TRouteAI-Idempotent") === "true" &&
      replayed?.content?.[0]?.text === claudeAnswer.content[0].text
  );
  check("a refusal is not replayed: the next attempt asks the upstream", refusedAgain.hit === null);
  layer.clearIdempotency();
}

console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
