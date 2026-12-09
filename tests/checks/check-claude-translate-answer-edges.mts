// Answer translation edges for Claude clients and from Claude upstreams:
//   - an OpenAI-format stream from a textual-reasoning route (DeepSeek-R1, QwQ) that writes its
//     reasoning inline as <think>...</think> reaches a Claude client as a thinking block, also
//     with the tags split across chunks; other routes keep a literal <think> as text; a stream
//     cut while a tag or reasoning is still held gives that text back before its error;
//   - a Gemini stream blocked for safety ends with stop_reason "refusal", not end_turn;
//   - a non-streamed Claude answer gives an OpenAI client length for max_tokens and
//     model_context_window_exceeded, stop for pause_turn and stop_sequence, content_filter for
//     refusal (and a Gemini client MAX_TOKENS / SAFETY).
// No network: the translators are called directly with made-up answers.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-answer-edges.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { translateResponse, initState, initTranslators } =
  await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const { translateNonStreamingResponse } =
  await import("../../open-sse/handlers/responseTranslator.ts");
const { openaiToClaudeResponse, flushTruncatedClaudeStream } =
  await import("../../open-sse/translator/response/openai-to-claude.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

// --- Inline <think> to Claude ---------------------------------------------------------------
function claudeStream(model: string, provider: string, pieces: string[]) {
  const state: Record<string, unknown> = { toolCalls: new Map(), provider };
  const events: any[] = [];
  const mk = (i: number, delta: Record<string, unknown>, fin: string | null = null) => ({
    id: "chatcmpl-abcdefgh",
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [
      { index: 0, delta: i === 0 ? { role: "assistant", ...delta } : delta, finish_reason: fin },
    ],
  });
  pieces.forEach((p, i) =>
    events.push(...(openaiToClaudeResponse(mk(i, { content: p }), state) || []))
  );
  events.push(...(openaiToClaudeResponse(mk(pieces.length, {}, "stop"), state) || []));
  events.push(...(openaiToClaudeResponse(null, state) || []));
  const blocks = new Map<number, { type: string; text: string }>();
  for (const e of events) {
    if (e.type === "content_block_start")
      blocks.set(e.index, { type: e.content_block.type, text: "" });
    if (e.type === "content_block_delta") {
      const b = blocks.get(e.index)!;
      b.text += e.delta.text ?? e.delta.thinking ?? "";
    }
  }
  return [...blocks.values()];
}
{
  const blocks = claudeStream("deepseek-r1", "deepseek", ["<think>plan it", "</think>The answer."]);
  check(
    "DeepSeek-R1: inline reasoning becomes a thinking block, then the answer text",
    blocks.length === 2 &&
      blocks[0].type === "thinking" &&
      blocks[0].text === "plan it" &&
      blocks[1].type === "text" &&
      blocks[1].text === "The answer.",
    JSON.stringify(blocks)
  );
  const split = claudeStream("qwq-32b", "groq", ["<thi", "nk>a", "b</th", "ink>", "Done", "!"]);
  check(
    "tags split across chunks are still found",
    split[0]?.type === "thinking" && split[0].text === "ab" && split.at(-1)?.text === "Done!",
    JSON.stringify(split)
  );
  const unclosed = claudeStream("deepseek-r1", "deepseek", ["<think>never closed"]);
  check(
    "an unclosed think block is flushed as thinking at the finish",
    unclosed.length === 1 && unclosed[0].type === "thinking" && unclosed[0].text === "never closed",
    JSON.stringify(unclosed)
  );
  const other = claudeStream("gpt-5.5", "openai", ["Use <think>", " tags like this."]);
  check(
    "another route keeps a literal <think> in the text",
    other.length === 1 &&
      other[0].type === "text" &&
      other[0].text === "Use <think> tags like this.",
    JSON.stringify(other)
  );
  const plain = claudeStream("deepseek-r1", "deepseek", ["Hello", " there"]);
  check(
    "a textual-reasoning route without tags is unchanged",
    plain.length === 1 && plain[0].text === "Hello there",
    JSON.stringify(plain)
  );
}

// A stream cut (no finish_reason) while the inline <think> split still holds text.
function cutClaudeStream(pieces: string[]) {
  const state: Record<string, unknown> = { toolCalls: new Map(), provider: "deepseek" };
  const events: any[] = [];
  pieces.forEach((p, i) =>
    events.push(
      ...(openaiToClaudeResponse(
        {
          id: "chatcmpl-abcdefgh",
          object: "chat.completion.chunk",
          created: 1,
          model: "deepseek-r1",
          choices: [{ index: 0, delta: { content: p }, finish_reason: null }],
        },
        state
      ) || [])
    )
  );
  const closing = flushTruncatedClaudeStream(state) || [];
  events.push(...closing);
  const blocks = new Map<number, { type: string; text: string; open: boolean }>();
  for (const e of events) {
    if (e.type === "content_block_start")
      blocks.set(e.index, { type: e.content_block.type, text: "", open: true });
    if (e.type === "content_block_delta") {
      const b = blocks.get(e.index)!;
      b.text += e.delta.text ?? e.delta.thinking ?? "";
    }
    if (e.type === "content_block_stop") blocks.get(e.index)!.open = false;
  }
  return { blocks: [...blocks.values()], error: (state.upstreamError as any)?.code };
}
{
  const half = cutClaudeStream(["Hello <thi"]);
  check(
    "a stream cut on half a <think> tag gives the held text back, then its error",
    half.blocks.length === 1 &&
      half.blocks[0].type === "text" &&
      half.blocks[0].text === "Hello <thi" &&
      !half.blocks[0].open &&
      half.error === "stream_early_eof",
    JSON.stringify(half)
  );
  const inside = cutClaudeStream(["<think>plan it</thi"]);
  check(
    "a stream cut inside a think block keeps the held reasoning in the thinking block",
    inside.blocks.length === 1 &&
      inside.blocks[0].type === "thinking" &&
      inside.blocks[0].text === "plan it</thi" &&
      !inside.blocks[0].open &&
      inside.error === "stream_early_eof",
    JSON.stringify(inside)
  );
  const after = cutClaudeStream(["<think>plan</think>The ans", "wer <th"]);
  check(
    "a stream cut after the reasoning keeps the answer and the held tag start as text",
    after.blocks.length === 2 &&
      after.blocks[0].type === "thinking" &&
      after.blocks[0].text === "plan" &&
      after.blocks[1].type === "text" &&
      after.blocks[1].text === "The answer <th" &&
      after.blocks.every((b) => !b.open),
    JSON.stringify(after)
  );
}

// --- Gemini safety to Claude ----------------------------------------------------------------
{
  for (const reason of ["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT"]) {
    const state: any = initState(FORMATS.CLAUDE);
    const events: any[] = [];
    events.push(
      ...translateResponse(
        FORMATS.GEMINI,
        FORMATS.CLAUDE,
        {
          candidates: [{ content: { role: "model", parts: [{ text: "Part" }] }, index: 0 }],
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
        { candidates: [{ content: { role: "model", parts: [] }, finishReason: reason, index: 0 }] },
        state
      )
    );
    const stop = events.find((e) => e.type === "message_delta")?.delta?.stop_reason;
    check(`Gemini ${reason} ends with refusal`, stop === "refusal", String(stop));
  }
}

// --- Claude non-streamed to OpenAI and Gemini ---------------------------------------------
{
  const claude = (stop_reason: string) => ({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-x",
    content: [{ type: "text", text: "partial" }],
    stop_reason,
    usage: { input_tokens: 1, output_tokens: 1 },
  });
  const expected: Record<string, string> = {
    end_turn: "stop",
    stop_sequence: "stop",
    pause_turn: "stop",
    tool_use: "tool_calls",
    max_tokens: "length",
    model_context_window_exceeded: "length",
    refusal: "content_filter",
    something_new: "stop",
  };
  for (const [stop, finish] of Object.entries(expected)) {
    const out: any = translateNonStreamingResponse(claude(stop), FORMATS.CLAUDE, FORMATS.OPENAI);
    const got = out?.choices?.[0]?.finish_reason;
    check(`Claude ${stop} -> OpenAI ${finish}`, got === finish, String(got));
  }
  const gem: any = translateNonStreamingResponse(
    claude("max_tokens"),
    FORMATS.CLAUDE,
    FORMATS.GEMINI
  );
  const gemReason = JSON.stringify(gem).match(/"finishReason":"([A-Z_]+)"/)?.[1];
  check("Claude max_tokens -> Gemini MAX_TOKENS", gemReason === "MAX_TOKENS", String(gemReason));
  const gemRefusal: any = translateNonStreamingResponse(
    claude("refusal"),
    FORMATS.CLAUDE,
    FORMATS.GEMINI
  );
  const gemRefusalReason = JSON.stringify(gemRefusal).match(/"finishReason":"([A-Z_]+)"/)?.[1];
  check("Claude refusal -> Gemini SAFETY", gemRefusalReason === "SAFETY", String(gemRefusalReason));
}

process.stdout.write(failed ? `\n${failed} FAILED\n` : "\nall passed\n");
process.exit(failed ? 1 : 0);
