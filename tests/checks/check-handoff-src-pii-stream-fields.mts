// Streamed answers with "PII response sanitization" on: e-mail addresses are masked, and nothing
// else of the stream changes.
// 1. Claude frames (what the Kiro Claude path and Claude providers send): each content block
//    keeps its own held-back tail. A block that stops drains only itself, so a block still open
//    keeps the start of an address until the rest arrives, and a text block after a thinking
//    block is still sent in full. Tails go out as typed deltas (text_delta / thinking_delta) of
//    their own block with the content_block_delta event line. Thinking signatures, tool ids and
//    redacted thinking pass as they are.
// 2. Chat Completions chunks (what the Kiro OpenAI path and OpenAI-like providers send):
//    `reasoning` and `reasoning_content` stay two fields; routing metadata (`provider`,
//    `native_finish_reason`, `reasoning_details[].format`) is never spliced into the text; an
//    encrypted reasoning record passes byte for byte; the tail is flushed without sending the
//    finish reason or usage again.
// 3. Responses events: cache keys, reasoning settings, annotations and events this code does not
//    know stay where they are and never land in the answer text; the answer deltas are masked
//    and keep their ids.
// In-process, no network. Run from the repository root:
//   sh tests/checks/run.sh check-handoff-src-pii-stream-fields.mts
process.env.PII_RESPONSE_SANITIZATION = "true";
process.env.PII_RESPONSE_SANITIZATION_MODE = "redact";
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
const { createPiiSseTransform } = await import("../../src/lib/streamingPiiTransform.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const MASK = "[EMAIL_REDACTED]";

type Frame = { event: string; data: any; raw: string };
async function run(input: string, chunkSize = 0): Promise<{ text: string; frames: Frame[] }> {
  const bytes = new TextEncoder().encode(input);
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      if (!chunkSize) controller.enqueue(bytes);
      else
        for (let i = 0; i < bytes.length; i += chunkSize) {
          controller.enqueue(bytes.slice(i, i + chunkSize));
        }
      controller.close();
    },
  });
  const reader = source.pipeThrough(createPiiSseTransform()).getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  const frames: Frame[] = [];
  let event = "";
  for (const line of text.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) {
      const raw = line.slice(5).trim();
      let data: any = raw;
      try {
        data = JSON.parse(raw);
      } catch {
        // [DONE] or raw text
      }
      frames.push({ event, data, raw });
      event = "";
    }
  }
  return { text, frames };
}
const chunk0 = (content: string) => ({
  id: "c0",
  object: "chat.completion.chunk",
  choices: [{ index: 0, delta: { content }, finish_reason: null }],
});
const sse = (frames: Array<[string | null, unknown]>) =>
  frames
    .map(([event, data]) => `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`)
    .join("");

// ── 1. Claude frames ────────────────────────────────────────────────────────────────────
const claudeText = (frames: Frame[], index: number, kind: "text_delta" | "thinking_delta") =>
  frames
    .filter((f) => f.data?.type === "content_block_delta" && f.data.index === index)
    .filter((f) => f.data.delta?.type === kind)
    .map((f) => (kind === "text_delta" ? f.data.delta.text : f.data.delta.thinking))
    .join("");
const SIGNATURE = "EqQBCkYIBhgCKkB+someone@example.com/abc==";
const sequential: Array<[string | null, unknown]> = [
  [
    "message_start",
    {
      type: "message_start",
      message: {
        id: "msg_1",
        role: "assistant",
        content: [],
        model: "claude",
        usage: { input_tokens: 5, output_tokens: 1 },
      },
    },
  ],
  [
    "content_block_start",
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
  ],
  [
    "content_block_delta",
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: "Ask think@example.com " },
    },
  ],
  [
    "content_block_delta",
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: "first." },
    },
  ],
  [
    "content_block_delta",
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "signature_delta", signature: SIGNATURE },
    },
  ],
  ["content_block_stop", { type: "content_block_stop", index: 0 }],
  [
    "content_block_start",
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
  ],
  [
    "content_block_delta",
    {
      type: "content_block_delta",
      index: 1,
      delta: { type: "text_delta", text: "Mail me at some" },
    },
  ],
  [
    "content_block_delta",
    {
      type: "content_block_delta",
      index: 1,
      delta: { type: "text_delta", text: "one@example.com today." },
    },
  ],
  ["content_block_stop", { type: "content_block_stop", index: 1 }],
  [
    "content_block_start",
    {
      type: "content_block_start",
      index: 2,
      content_block: { type: "redacted_thinking", data: "opaque-x@example.com" },
    },
  ],
  ["content_block_stop", { type: "content_block_stop", index: 2 }],
  [
    "message_delta",
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 9 },
    },
  ],
  ["message_stop", { type: "message_stop" }],
];
for (const chunkSize of [0, 7]) {
  const label = chunkSize ? " (sent in 7-byte pieces)" : "";
  const { frames } = await run(sse(sequential), chunkSize);
  check(
    `claude: the thinking block is masked and complete${label}`,
    claudeText(frames, 0, "thinking_delta") === `Ask ${MASK} first.`,
    claudeText(frames, 0, "thinking_delta")
  );
  check(
    `claude: the text block after a thinking block is sent in full${label}`,
    claudeText(frames, 1, "text_delta") === `Mail me at ${MASK} today.`,
    claudeText(frames, 1, "text_delta")
  );
  const stopAt = frames.findIndex((f) => f.data?.type === "message_delta");
  const lastText = frames
    .map((f, i) => [f, i] as const)
    .filter(([f]) => f.data?.delta?.type === "text_delta")
    .pop();
  check(
    `claude: the text tail comes before message_delta${label}`,
    !!lastText && lastText[1] < stopAt
  );
  const flushFrames = frames.filter(
    (f) => f.data?.type === "content_block_delta" && f.event !== "content_block_delta"
  );
  check(
    `claude: every delta has the content_block_delta event line${label}`,
    flushFrames.length === 0
  );
  const sig = frames.find((f) => f.data?.delta?.type === "signature_delta");
  check(
    `claude: the thinking signature passes as it is${label}`,
    sig?.data.delta.signature === SIGNATURE
  );
  const redacted = frames.find((f) => f.data?.content_block?.type === "redacted_thinking");
  check(
    `claude: redacted thinking passes as it is${label}`,
    redacted?.data.content_block.data === "opaque-x@example.com"
  );
  check(
    `claude: no text lands in another block${label}`,
    claudeText(frames, 0, "text_delta") === "" &&
      claudeText(frames, 1, "thinking_delta") === "" &&
      claudeText(frames, 2, "text_delta") === ""
  );
  check(
    `claude: message and usage frames are unchanged${label}`,
    frames[0]?.data?.message?.id === "msg_1" &&
      frames.find((f) => f.data?.type === "message_delta")?.data.usage.output_tokens === 9
  );
}

// A block still open keeps the start of an address while another block starts and stops.
const interleaved: Array<[string | null, unknown]> = [
  [
    "content_block_start",
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  ],
  [
    "content_block_delta",
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "write to some" } },
  ],
  [
    "content_block_start",
    {
      type: "content_block_start",
      index: 1,
      content_block: { type: "tool_use", id: "toolu_abc@example.com", name: "lookup", input: {} },
    },
  ],
  [
    "content_block_delta",
    {
      type: "content_block_delta",
      index: 1,
      delta: { type: "input_json_delta", partial_json: '{"q":"x"}' },
    },
  ],
  ["content_block_stop", { type: "content_block_stop", index: 1 }],
  [
    "content_block_delta",
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "one@example.com now" },
    },
  ],
  ["content_block_stop", { type: "content_block_stop", index: 0 }],
  ["message_stop", { type: "message_stop" }],
];
{
  const { frames, text } = await run(sse(interleaved));
  check(
    "claude: the open block's address is masked whole when another block stops",
    claudeText(frames, 0, "text_delta") === `write to ${MASK} now` && !text.includes("someone"),
    claudeText(frames, 0, "text_delta")
  );
  const tool = frames.find((f) => f.data?.content_block?.type === "tool_use")?.data.content_block;
  check(
    "claude: a tool id passes as it is",
    tool?.id === "toolu_abc@example.com" && tool?.name === "lookup"
  );
  check(
    "claude: tool input JSON passes as it is",
    frames.some((f) => f.data?.delta?.partial_json === '{"q":"x"}')
  );
}

// Without event lines (some clients read data lines only), the flush adds none.
{
  const plain = sequential.map(([, data]) => [null, data] as [null, unknown]);
  const { frames, text } = await run(sse(plain));
  check(
    "claude without event lines: the text is complete and no event line is added",
    claudeText(frames, 1, "text_delta") === `Mail me at ${MASK} today.` && !text.includes("event:"),
    claudeText(frames, 1, "text_delta")
  );
}

// ── 2. Chat Completions chunks ──────────────────────────────────────────────────────────
const ENCRYPTED = {
  type: "reasoning.encrypted",
  data: "enc-blob-secret@example.com-zz",
  id: "rd_1",
  format: "anthropic-claude-v1",
  index: 3,
  extension: { kept: "as-is@example.com" },
};
const chat: Array<[string | null, unknown]> = [
  [
    null,
    {
      id: "gen-1",
      object: "chat.completion.chunk",
      created: 1,
      model: "m",
      provider: "OpenRouter",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            reasoning: "plan for plan@example.com ",
            reasoning_content: "rc for rc@example.com ",
            reasoning_details: [
              { type: "reasoning.text", text: "detail", format: "anthropic-claude-v1", index: 0 },
              ENCRYPTED,
            ],
          },
          native_finish_reason: null,
          finish_reason: null,
        },
      ],
    },
  ],
  [
    null,
    {
      id: "gen-1",
      object: "chat.completion.chunk",
      created: 1,
      model: "m",
      provider: "OpenRouter",
      choices: [{ index: 0, delta: { content: "Hello hello@example.com" } }],
    },
  ],
  [
    null,
    {
      id: "gen-1",
      object: "chat.completion.chunk",
      created: 1,
      model: "m",
      provider: "OpenRouter",
      choices: [{ index: 0, delta: {}, finish_reason: "stop", native_finish_reason: "end_turn" }],
      usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
    },
  ],
];
{
  const { frames, text } = await run(sse(chat) + "data: [DONE]\n\n");
  const chunks = frames.filter((f) => typeof f.data === "object");
  const joined = (field: string) =>
    chunks.map((f) => f.data.choices?.[0]?.delta?.[field] ?? "").join("");
  check(
    "chat: content is masked and complete",
    joined("content") === `Hello ${MASK}`,
    joined("content")
  );
  check(
    "chat: reasoning_content stays its own field",
    joined("reasoning_content") === `rc for ${MASK} `,
    joined("reasoning_content")
  );
  check(
    "chat: reasoning stays its own field",
    joined("reasoning").startsWith(`plan for ${MASK} `) && !joined("reasoning").includes("rc for"),
    joined("reasoning")
  );
  check(
    "chat: routing metadata is never answer text",
    !/OpenRouter|anthropic-claude-v1|end_turn/.test(
      joined("content") + joined("reasoning") + joined("reasoning_content")
    )
  );
  check(
    "chat: provider is kept in every chunk",
    chunks.every((f) => f.data.provider === "OpenRouter")
  );
  const details = chunks[0]?.data.choices[0].delta.reasoning_details;
  check(
    "chat: the encrypted reasoning record passes byte for byte",
    JSON.stringify(details?.[1]) === JSON.stringify(ENCRYPTED),
    JSON.stringify(details?.[1])
  );
  check(
    "chat: the reasoning detail keeps its format",
    details?.[0]?.format === "anthropic-claude-v1"
  );
  check(
    "chat: the encrypted record's index does not open a choice",
    chunks.every((f) => f.data.choices.every((c: any) => (c.index ?? 0) === 0))
  );
  check(
    "chat: one finish reason and one usage, the flush sends neither again",
    chunks.filter((f) => f.data.choices.some((c: any) => c.finish_reason)).length === 1 &&
      chunks.filter((f) => f.data.usage).length === 1
  );
  check(
    "chat: native_finish_reason is kept",
    chunks.some((f) => f.data.choices[0]?.native_finish_reason === "end_turn")
  );
  check(
    "chat: no address leaks outside the encrypted record",
    !text.replace(JSON.stringify(ENCRYPTED), "").match(/[a-z]+@example\.com/),
    text.match(/[a-z.-]+@example\.com/g)?.join(",")
  );
}

// ── 3. Responses events ─────────────────────────────────────────────────────────────────
const resp: Array<[string | null, unknown]> = [
  [
    "response.created",
    {
      type: "response.created",
      sequence_number: 0,
      response: {
        id: "resp_1",
        status: "in_progress",
        prompt_cache_key: "pck-alpha",
        reasoning: { effort: "high", summary: "auto" },
        metadata: { note: "telemetry-note" },
      },
    },
  ],
  [
    "response.output_item.added",
    {
      type: "response.output_item.added",
      sequence_number: 1,
      output_index: 0,
      item: { id: "msg_1", type: "message", role: "assistant", content: [] },
    },
  ],
  [
    "response.output_text.delta",
    {
      type: "response.output_text.delta",
      sequence_number: 2,
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      delta: "Hi mail@example",
    },
  ],
  [
    "response.output_text.annotation.added",
    {
      type: "response.output_text.annotation.added",
      sequence_number: 3,
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      annotation_index: 0,
      annotation: {
        type: "url_citation",
        url: "https://example.com/a",
        title: "Contact cite@example.com",
      },
    },
  ],
  [
    "response.custom.unknown",
    { type: "response.custom.unknown", sequence_number: 4, info: "telemetry-value" },
  ],
  [
    "response.output_text.delta",
    {
      type: "response.output_text.delta",
      sequence_number: 5,
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      delta: ".com bye",
    },
  ],
  [
    "response.output_text.done",
    {
      type: "response.output_text.done",
      sequence_number: 6,
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      text: "Hi mail@example.com bye",
    },
  ],
  [
    "response.completed",
    {
      type: "response.completed",
      sequence_number: 7,
      response: {
        id: "resp_1",
        status: "completed",
        prompt_cache_key: "pck-alpha",
        output: [
          {
            id: "msg_1",
            type: "message",
            content: [{ type: "output_text", text: "Hi mail@example.com bye" }],
          },
        ],
        usage: { input_tokens: 1, output_tokens: 2 },
      },
    },
  ],
];
{
  const { frames } = await run(sse(resp));
  const deltas = frames.filter((f) => f.data?.type === "response.output_text.delta");
  const answer = deltas.map((f) => f.data.delta).join("");
  check("responses: the answer is masked and complete", answer === `Hi ${MASK} bye`, answer);
  check(
    "responses: metadata never lands in the answer",
    !/pck-alpha|high|auto|telemetry/.test(answer)
  );
  check(
    "responses: every answer delta keeps its ids",
    deltas.every((f) => f.data.item_id === "msg_1" && f.data.content_index === 0)
  );
  const created = frames.find((f) => f.data?.type === "response.created")?.data.response;
  check(
    "responses: the cache key and reasoning settings stay in place",
    created?.prompt_cache_key === "pck-alpha" &&
      created?.reasoning?.effort === "high" &&
      created?.reasoning?.summary === "auto" &&
      created?.metadata?.note === "telemetry-note",
    JSON.stringify(created)
  );
  check(
    "responses: an unknown event keeps its value",
    frames.find((f) => f.data?.type === "response.custom.unknown")?.data.info === "telemetry-value"
  );
  const annotation = frames.find((f) => f.data?.type === "response.output_text.annotation.added")
    ?.data.annotation;
  check(
    "responses: an annotation is masked in place",
    annotation?.title === `Contact ${MASK}` && annotation?.url === "https://example.com/a",
    JSON.stringify(annotation)
  );
  const done = frames.find((f) => f.data?.type === "response.output_text.done")?.data;
  const completed = frames.find((f) => f.data?.type === "response.completed")?.data.response;
  check(
    "responses: the done text and the final output are masked",
    done?.text === `Hi ${MASK} bye` &&
      completed?.output?.[0]?.content?.[0]?.text === `Hi ${MASK} bye`
  );
  check(
    "responses: each event keeps its own event line",
    frames.every((f) => !f.data?.type || f.event === f.data.type),
    frames.map((f) => `${f.event}/${f.data?.type}`).join(" ")
  );
  check(
    "responses: no frame is sent twice",
    new Set(frames.map((f) => f.data?.sequence_number).filter((n) => n !== undefined)).size ===
      frames.filter((f) => f.data?.sequence_number !== undefined).length
  );
}

// ── Claude error frame: a stream that fails midway ─────────────────────────────────────
// The error frame ends the answer. Every held-back tail goes out before it as a typed delta of
// its own block, the error message is masked where it sits, and nothing comes after it: the
// message never goes through an answer buffer, so it neither goes out empty nor comes back at
// the end glued to the answer's tail.
{
  const answer = "Hello there, mail err@example.com please, the report is ready";
  const thinking = "Check think@example.com first";
  const error = {
    type: "error",
    error: { type: "overloaded_error", message: "Overloaded, write to ops@example.com" },
  };
  const start: [string | null, unknown] = [
    "message_start",
    { type: "message_start", message: { id: "msg_e", role: "assistant", content: [] } },
  ];
  const textBlock = (index: number): Array<[string | null, unknown]> => [
    [
      "content_block_start",
      { type: "content_block_start", index, content_block: { type: "text", text: "" } },
    ],
    [
      "content_block_delta",
      { type: "content_block_delta", index, delta: { type: "text_delta", text: answer } },
    ],
  ];
  const masked = answer.replace("err@example.com", MASK);
  const expectError = (name: string, frames: Frame[], blocks: number[]) => {
    const errors = frames.filter((f) => f.data?.type === "error");
    check(`${name}: one error frame`, errors.length === 1, String(errors.length));
    const at = frames.findIndex((f) => f.data?.type === "error");
    check(
      `${name}: the error message is masked where it sits`,
      errors[0]?.data.error.message === `Overloaded, write to ${MASK}` &&
        errors[0]?.data.error.type === "overloaded_error" &&
        errors[0]?.event === "error",
      JSON.stringify(errors.map((f) => f.data.error))
    );
    const before = frames.slice(0, at);
    for (const index of blocks) {
      check(
        `${name}: block ${index} is sent in full before the error`,
        claudeText(before, index, "text_delta") === masked,
        claudeText(before, index, "text_delta")
      );
    }
    check(
      `${name}: the drained tails carry the content_block_delta event line`,
      before
        .filter((f) => f.data?.type === "content_block_delta")
        .every((f) => f.event === "content_block_delta")
    );
    check(`${name}: nothing comes after the error`, at === frames.length - 1, String(at));
  };

  const one = sse([start, ...textBlock(0), ["error", error]]);
  expectError("claude error", (await run(one)).frames, [0]);
  expectError("claude error, 7-byte chunks", (await run(one, 7)).frames, [0]);

  // Two blocks still open: a thinking block and a text block, both drained before the error.
  const two = await run(
    sse([
      start,
      [
        "content_block_start",
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "" },
        },
      ],
      [
        "content_block_delta",
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking } },
      ],
      ...textBlock(1),
      ["error", error],
    ])
  );
  expectError("claude error, two open blocks", two.frames, [1]);
  const at = two.frames.findIndex((f) => f.data?.type === "error");
  check(
    "claude error, two open blocks: the thinking is sent in full before the error",
    claudeText(two.frames.slice(0, at), 0, "thinking_delta") ===
      thinking.replace("think@example.com", MASK)
  );

  // An error after the answer has ended: the tails were drained by message_stop already.
  const late = await run(
    sse([
      start,
      ...textBlock(0),
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["message_stop", { type: "message_stop" }],
      ["error", error],
    ])
  );
  check(
    "claude error after message_stop: the answer is sent once, the error once",
    claudeText(late.frames, 0, "text_delta") === masked &&
      late.frames.filter((f) => f.data?.type === "error").length === 1 &&
      late.frames.at(-1)?.data?.error?.message === `Overloaded, write to ${MASK}`
  );

  // A Responses `error` event keeps its fields at the root: it is not a Claude frame and is
  // never answered with Claude deltas.
  const responsesError = await run(
    sse([
      [
        "response.output_text.delta",
        {
          type: "response.output_text.delta",
          output_index: 0,
          content_index: 0,
          item_id: "msg_r",
          delta: "Partial answer",
        },
      ],
      ["error", { type: "error", code: "server_error", message: "Upstream failed" }],
    ])
  );
  check(
    "responses error event: no Claude delta is made up for it",
    responsesError.frames.every((f) => f.data?.type !== "content_block_delta"),
    responsesError.frames.map((f) => f.data?.type).join(" ")
  );
}

// ── OpenAI-format error frames: a stream that fails midway ────────────────────────────────
// The gateway's in-band error (`finish_reason: "error"` beside `error`) and a context overflow
// (`{"error":{...}}` with no choices) end the answer like the Claude error frame: the whole answer
// goes out before it as answer text, the error message is masked where it sits, and its code and
// type stay as they are (an OpenAI agent compacts on context_length_exceeded).
{
  const answer = `${"The build log says the step failed. ".repeat(9)}Contact ops@example.com now`;
  const masked = answer.replace("ops@example.com", MASK);
  const words = answer.match(/.{1,17}/gs) || [];
  const chunk = (content: string) => ({
    id: "c1",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  });
  const inband = {
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: {}, finish_reason: "error" }],
    error: {
      message: "Upstream failed, see admin@example.com",
      type: "server_error",
      code: "server_error",
    },
  };
  const overflow = {
    error: {
      message: "prompt is too long: 210000 tokens > 200000 maximum",
      type: "invalid_request_error",
      code: "context_length_exceeded",
    },
  };
  const chatText = (frames: Frame[]) =>
    frames
      .filter((f) => Array.isArray(f.data?.choices) && !f.data?.error)
      .map((f) => f.data.choices.map((c: any) => c.delta?.content ?? "").join(""))
      .join("");
  const expectChatError = (
    name: string,
    frames: Frame[],
    want: { message: string; type: string; code: string }
  ) => {
    const errors = frames.filter((f) => f.data && typeof f.data === "object" && f.data.error);
    check(`${name}: one error frame`, errors.length === 1, String(errors.length));
    check(
      `${name}: the error keeps its masked message, its type and its code`,
      errors[0]?.data.error.message === want.message &&
        errors[0]?.data.error.type === want.type &&
        errors[0]?.data.error.code === want.code,
      JSON.stringify(errors.map((f) => f.data.error))
    );
    const at = frames.findIndex((f) => f.data && typeof f.data === "object" && f.data.error);
    check(
      `${name}: the whole answer goes out before the error, masked`,
      chatText(frames.slice(0, at)) === masked && chatText(frames.slice(at)) === "",
      JSON.stringify(chatText(frames)).slice(-80)
    );
  };
  for (const chunkSize of [0, 7]) {
    const label = chunkSize ? ", 7-byte chunks" : "";
    const a = await run(
      sse([...words.map((w) => [null, chunk(w)] as [null, unknown]), [null, inband]]) +
        "data: [DONE]\n\n",
      chunkSize
    );
    expectChatError(`chat in-band error${label}`, a.frames, {
      message: `Upstream failed, see ${MASK}`,
      type: "server_error",
      code: "server_error",
    });
    check(
      `chat in-band error${label}: the error frame still says finish_reason error`,
      a.frames.some((f) => f.data?.error && f.data.choices?.[0]?.finish_reason === "error")
    );
    const b = await run(
      sse([...words.map((w) => [null, chunk(w)] as [null, unknown]), [null, overflow]]),
      chunkSize
    );
    expectChatError(`chat context overflow${label}`, b.frames, overflow.error);
  }
  // An error frame as the first frame: no answer is made up, the error goes out once.
  const first = await run(sse([[null, inband]]));
  check(
    "chat in-band error first: one frame, masked",
    first.frames.filter((f) => f.data?.error).length === 1 &&
      first.frames[0]?.data?.error?.message === `Upstream failed, see ${MASK}`,
    JSON.stringify(first.frames.map((f) => f.data))
  );
}

// ── Metadata names are protocol values only where providers put them ───────────────────
// Mistral's `p` padding sits at the root of a chunk; the same names inside tool input (a Gemini
// functionCall.args object with a `p`, `format` or `provider` field) are user data and masked.
{
  const gemini = {
    candidates: [
      {
        content: {
          role: "model",
          parts: [
            {
              functionCall: {
                name: "send",
                args: {
                  p: "a@example.com",
                  format: "b@example.com",
                  provider: "c@example.com",
                  request_id: "d@example.com",
                },
              },
            },
          ],
        },
        finishReason: "STOP",
      },
    ],
  };
  const g = await run(sse([[null, gemini]]));
  const args = g.frames.find((f) => f.data?.candidates)?.data.candidates[0].content.parts[0]
    .functionCall.args;
  check(
    "gemini functionCall.args fields named p, format, provider, request_id are masked",
    !!args && Object.values(args).every((v) => v === MASK),
    JSON.stringify(args)
  );
  const mistral = await run(
    sse([
      [null, { ...chunk0("Hi there"), p: "abcDEF123someone@example.com" }],
      [
        null,
        {
          ...chunk0(" friend"),
          p: "zz",
          choices: [{ index: 0, delta: { content: " friend" }, finish_reason: "stop" }],
        },
      ],
    ])
  );
  check(
    "mistral's root p padding passes as it is and never lands in the answer",
    mistral.frames[0]?.data?.p === "abcDEF123someone@example.com" &&
      !mistral.text.includes('"content":"abcDEF'),
    mistral.text.slice(0, 200)
  );
  const sig = await run(
    sse([
      [null, chunk0("Thinking done.")],
      [
        null,
        {
          id: "c",
          object: "chat.completion.chunk",
          choices: [
            {
              index: 0,
              delta: { reasoning_signature: "sig+someone@example.com/==" },
              finish_reason: null,
            },
          ],
        },
      ],
      [
        null,
        {
          id: "c",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        },
      ],
    ])
  );
  check(
    "a Chat delta's reasoning signature passes as it is and never lands in the answer text",
    sig.frames.some(
      (f) => f.data?.choices?.[0]?.delta?.reasoning_signature === "sig+someone@example.com/=="
    ) &&
      !sig.frames.some((f) => String(f.data?.choices?.[0]?.delta?.content ?? "").includes("sig+")),
    sig.text.slice(0, 400)
  );
}

// ── Token log probabilities ─────────────────────────────────────────────────────────────
// `choices[].logprobs` (Chat) and `candidates[].logprobsResult` (Gemini) describe the answer's
// tokens; they are not answer text. They pass as they are, in the live pass and in the flush,
// and their tokens never land in the answer.
{
  const lp = (...tokens: string[]) => ({
    content: tokens.map((token) => ({
      token,
      logprob: -0.5,
      bytes: [...new TextEncoder().encode(token)],
      top_logprobs: [
        { token, logprob: -0.5, bytes: null },
        { token: "Hi", logprob: -2, bytes: null },
      ],
    })),
    refusal: null,
  });
  const chunk = (choice: Record<string, unknown>) => ({
    id: "c1",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    choices: [{ index: 0, ...choice }],
  });
  const input: Array<[string | null, unknown]> = [
    [null, chunk({ delta: { role: "assistant", content: "Hello " }, logprobs: lp("Hello") })],
    [null, chunk({ delta: { content: "world" }, logprobs: lp(" world") })],
    [null, chunk({ delta: { content: ", mail me@exa" }, logprobs: null })],
    [null, chunk({ delta: { content: "mple.com" }, logprobs: null })],
    [null, chunk({ delta: {}, finish_reason: "stop", logprobs: lp("") })],
  ];
  const { frames } = await run(sse(input) + "data: [DONE]\n\n");
  const chunks = frames.filter((f) => typeof f.data === "object");
  const content = chunks.map((f) => f.data.choices?.[0]?.delta?.content ?? "").join("");
  check(
    "logprobs: the answer text is whole and masked, no token spliced in",
    content === `Hello world, mail ${MASK}`,
    content
  );
  const tokens = chunks.flatMap((f) =>
    (f.data.choices?.[0]?.logprobs?.content ?? []).flatMap((t: any) => [
      t.token,
      ...t.top_logprobs.map((top: any) => top.token),
    ])
  );
  check(
    "logprobs: every token and top token passes as it is",
    JSON.stringify(tokens) ===
      JSON.stringify(["Hello", "Hello", "Hi", " world", " world", "Hi", "", "", "Hi"]),
    JSON.stringify(tokens)
  );
  check(
    "logprobs: the flush sends the finish reason once",
    chunks.filter((f) => f.data.choices.some((c: any) => c.finish_reason)).length === 1
  );

  const gemini = (text: string, token: string) => ({
    candidates: [
      {
        index: 0,
        content: { role: "model", parts: [{ text }] },
        logprobsResult: {
          topCandidates: [{ candidates: [{ token, logProbability: -0.5 }] }],
          chosenCandidates: [{ token, logProbability: -0.5 }],
        },
        avgLogprobs: -0.5,
      },
    ],
  });
  const g = await run(
    sse([
      [null, gemini("Hello ", "Hello")],
      [null, gemini("world", " world")],
    ])
  );
  const gChunks = g.frames.filter((f) => typeof f.data === "object");
  const gText = gChunks
    .map((f) => f.data.candidates?.[0]?.content?.parts?.[0]?.text ?? "")
    .join("");
  check("logprobs: Gemini text is whole", gText === "Hello world", gText);
  const gTokens = gChunks.flatMap((f) => {
    const r = f.data.candidates?.[0]?.logprobsResult;
    return r ? [r.chosenCandidates[0].token, r.topCandidates[0].candidates[0].token] : [];
  });
  check(
    "logprobs: Gemini tokens pass as they are",
    JSON.stringify(gTokens) === JSON.stringify(["Hello", "Hello", " world", " world"]),
    JSON.stringify(gTokens)
  );
}

// ── Cost: a long Claude answer through the transform ────────────────────────────────────
{
  const many: Array<[string | null, unknown]> = [
    [
      "content_block_start",
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    ],
  ];
  for (let i = 0; i < 4000; i++) {
    many.push([
      "content_block_delta",
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: `word ${i % 10} ` },
      },
    ]);
  }
  many.push(
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_stop", { type: "message_stop" }]
  );
  const started = performance.now();
  const { frames } = await run(sse(many));
  const ms = performance.now() - started;
  const text = claudeText(frames, 0, "text_delta");
  check(
    `a 4000-delta answer passes whole (${ms.toFixed(0)} ms)`,
    text.length === 4000 * 7,
    String(text.length)
  );
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
