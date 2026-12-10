// Thinking blocks written for a Claude client from an OpenAI-format or Gemini upstream carry a
// `signature` field ("" when the upstream gave none), streamed and not, so strict Claude clients
// can parse them. A real signature still reaches the client. Streamed tool-call arguments are
// emitted unchanged whatever shape the upstream streams them in (deltas, growing snapshots,
// repeats, an object).
// No network: the translators are called directly with made-up upstream chunks.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-thinking-signature.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { translateResponse, initState, initTranslators } =
  await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const { translateNonStreamingResponse } =
  await import("../../open-sse/handlers/responseTranslator.ts");
const { openaiToClaudeResponse } =
  await import("../../open-sse/translator/response/openai-to-claude.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const mk = (i: number, delta: Record<string, unknown>, fin: string | null = null) => ({
  id: "chatcmpl-fake",
  object: "chat.completion.chunk",
  created: 1,
  model: "fake-model",
  choices: [
    { index: 0, delta: i === 0 ? { role: "assistant", ...delta } : delta, finish_reason: fin },
  ],
});
const runOpenAI = (deltas: Record<string, unknown>[], finish = "stop") => {
  const state: Record<string, unknown> = { toolCalls: new Map() };
  const events: any[] = [];
  deltas.forEach((d, i) => events.push(...(openaiToClaudeResponse(mk(i, d), state) || [])));
  events.push(...(openaiToClaudeResponse(mk(deltas.length, {}, finish), state) || []));
  events.push(...(openaiToClaudeResponse(null, state) || []));
  return events;
};
const thinkingStarts = (events: any[]) =>
  events.filter((e) => e.type === "content_block_start" && e.content_block?.type === "thinking");

// Streamed OpenAI reasoning: the thinking block opens with signature "".
{
  const events = runOpenAI([{ reasoning_content: "plan" }, { content: "Answer." }]);
  const starts = thinkingStarts(events);
  check(
    'OpenAI stream: thinking block starts with signature ""',
    starts.length === 1 && starts[0].content_block.signature === "",
    JSON.stringify(starts.map((s) => s.content_block))
  );
}
// A real signature still arrives as signature_delta after the empty start.
{
  const events = runOpenAI([
    { reasoning_content: "plan" },
    { reasoning_signature: "sig-abc" },
    { content: "Answer." },
  ]);
  const sig = events.find((e) => e.delta?.type === "signature_delta");
  check(
    "OpenAI stream: a real signature is still sent as signature_delta",
    thinkingStarts(events)[0]?.content_block.signature === "" && sig?.delta.signature === "sig-abc"
  );
}
{
  const events = runOpenAI([{ reasoning_signature: "sig-only" }, { content: "Answer." }]);
  const starts = thinkingStarts(events);
  check(
    'OpenAI stream: a signature-only block also opens with signature ""',
    starts.length === 1 && starts[0].content_block.signature === ""
  );
}

// Gemini thought parts streamed to a Claude client.
{
  const state: any = initState(FORMATS.CLAUDE);
  const events: any[] = [];
  events.push(
    ...translateResponse(
      FORMATS.GEMINI,
      FORMATS.CLAUDE,
      {
        candidates: [
          { content: { role: "model", parts: [{ text: "thinking...", thought: true }] }, index: 0 },
        ],
        modelVersion: "gemini-fake",
        responseId: "r1",
      },
      state
    )
  );
  events.push(
    ...translateResponse(
      FORMATS.GEMINI,
      FORMATS.CLAUDE,
      {
        candidates: [
          { content: { role: "model", parts: [{ text: "Hi" }] }, finishReason: "STOP", index: 0 },
        ],
        modelVersion: "gemini-fake",
      },
      state
    )
  );
  const starts = thinkingStarts(events);
  check(
    'Gemini stream: thinking block starts with signature ""',
    starts.length === 1 && starts[0].content_block.signature === "",
    JSON.stringify(starts.map((s) => s.content_block))
  );
}

// Not streamed: OpenAI answer with reasoning to a Claude client.
{
  const body = {
    id: "chatcmpl-1",
    object: "chat.completion",
    model: "fake-model",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: "Answer.", reasoning_content: "plan" },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
  const out: any = translateNonStreamingResponse(body, FORMATS.OPENAI, FORMATS.CLAUDE);
  const thinking = out?.content?.find((b: any) => b.type === "thinking");
  check(
    'non-streamed: thinking block has signature ""',
    thinking?.thinking === "plan" && thinking.signature === "",
    JSON.stringify(thinking)
  );
  const signed: any = translateNonStreamingResponse(
    {
      ...body,
      choices: [
        {
          ...body.choices[0],
          message: { ...body.choices[0].message, reasoning_signature: "sig-xyz" },
        },
      ],
    },
    FORMATS.OPENAI,
    FORMATS.CLAUDE
  );
  const signedBlock = signed?.content?.find((b: any) => b.type === "thinking");
  check("non-streamed: a real signature is kept", signedBlock?.signature === "sig-xyz");
  const plain: any = translateNonStreamingResponse(
    {
      ...body,
      choices: [{ ...body.choices[0], message: { role: "assistant", content: "Answer." } }],
    },
    FORMATS.OPENAI,
    FORMATS.CLAUDE
  );
  check(
    "non-streamed: no reasoning, no thinking block",
    !plain?.content?.some((b: any) => b.type === "thinking")
  );
}

// Streamed tool-call arguments in every upstream shape.
const toolRun = (pieces: unknown[]) => {
  const deltas = pieces.map((args, i) => ({
    tool_calls: [
      {
        index: 0,
        ...(i === 0 ? { id: "call_1", type: "function" } : {}),
        function: { ...(i === 0 ? { name: "write_file" } : {}), arguments: args },
      },
    ],
  }));
  const events = runOpenAI(deltas, "tool_calls");
  return events
    .filter((e) => e.type === "content_block_delta" && e.delta?.type === "input_json_delta")
    .map((e) => e.delta.partial_json)
    .join("");
};
{
  const whole = '{"path":"a.txt","content":"ll xx"}';
  const pieces = ['{"path":"a', '.txt","con', 'tent":"l', "l", " x", "x", '"}'];
  check(
    "incremental deltas join to the exact arguments",
    toolRun(pieces) === whole,
    toolRun(pieces)
  );
  const snapshots = pieces.map((_, i) => pieces.slice(0, i + 1).join(""));
  check("growing snapshots are not duplicated", toolRun(snapshots) === whole, toolRun(snapshots));
  const repeats = ['{"path":"a.txt"', '{"path":"a.txt"', '{"path":"a.txt"}'];
  check(
    "a repeated snapshot adds nothing",
    toolRun(repeats) === '{"path":"a.txt"}',
    toolRun(repeats)
  );
  const asObject = toolRun([{ path: "a.txt" }]);
  check("arguments sent as an object become its JSON", asObject === '{"path":"a.txt"}', asObject);
  const withEmpty = toolRun(['{"a":', "", "1}"]);
  check("an empty fragment in the middle changes nothing", withEmpty === '{"a":1}', withEmpty);
}

process.stdout.write(failed ? `\n${failed} FAILED\n` : "\nall passed\n");
process.exit(failed ? 1 : 0);
