// A text block that is exactly "(empty)" in a Kiro answer never reaches the client: a model that
// sees its earlier tool turns as "(empty)" in the history writes the same text before its next
// tool call, and a client that gets it sends it back, so the pattern feeds itself. Checked for
// both answer shapes (Anthropic events written directly, OpenAI chunks), streamed and not, with
// the mark split over several frames; ordinary text is not held back, text that only starts
// like the mark still arrives in full, and an answer that is nothing but the mark keeps it (an
// answer with no content block is an error for a Claude client). Fake data only; no network.
// Run from the repository root:
//   sh tests/checks/run.sh check-kiro-answer-empty-mark.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { KiroExecutor } = await import("../../open-sse/executors/kiro.ts");
const { crc32 } = await import("../../open-sse/executors/kiro/eventstream.ts");
const { couldBeEmptyMark, KIRO_EMPTY_MARK_SPACE_LIMIT } =
  await import("../../open-sse/executors/kiro/answer.ts");
const { initTranslators } = await import("../../open-sse/translator/index.ts");
const { createSSEStream } = await import("../../open-sse/utils/stream.ts");
const { assembleKiroClaudeMessage } =
  await import("../../open-sse/translator/response/kiro-to-claude.ts");
const { parseSSEToOpenAIResponse, parseSSEToClaudeResponse } =
  await import("../../open-sse/handlers/sseParser.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
type Json = any;

const enc = new TextEncoder();
function frame(type: string, payload: unknown): Uint8Array {
  const headerBytes: number[] = [];
  for (const [name, value] of [
    [":message-type", "event"],
    [":content-type", "application/json"],
    [":event-type", type],
  ]) {
    const n = enc.encode(name);
    const v = enc.encode(value);
    headerBytes.push(n.length, ...n, 7, v.length >> 8, v.length & 0xff, ...v);
  }
  const body = enc.encode(JSON.stringify(payload));
  const total = 12 + headerBytes.length + body.length + 4;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, total);
  view.setUint32(4, headerBytes.length);
  view.setUint32(8, crc32(out.slice(0, 8)));
  out.set(headerBytes, 12);
  out.set(body, 12 + headerBytes.length);
  view.setUint32(total - 4, crc32(out.slice(0, total - 4)));
  return out;
}
const text = (t: string) => frame("assistantResponseEvent", { content: t });
const thinking = (t: string) => frame("reasoningContentEvent", { text: t });
const signature = (s: string) => frame("reasoningContentEvent", { signature: s });
const TOOL_ID = "toolu_bdrk_01AAAAAAAAAAAAAAAAAAAAAAAA";
const tool = (id = TOOL_ID, name = "Read") => [
  frame("toolUseEvent", { name, toolUseId: id }),
  frame("toolUseEvent", { input: '{"file_path":"/a"}', name, toolUseId: id }),
  frame("toolUseEvent", { name, stop: true, toolUseId: id }),
];
const closing = (stopReason = "END_TURN") => [
  frame("metadataEvent", { stopReason }),
  frame("contextUsageEvent", { contextUsagePercentage: 1 }),
  frame("meteringEvent", { unit: "credit", usage: 0.1 }),
];
const body = (frames: Uint8Array[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const f of frames) c.enqueue(f);
      c.close();
    },
  });
const MODEL = "claude-sonnet-5";
const REQUEST = {
  model: MODEL,
  max_tokens: 1000,
  messages: [{ role: "user", content: "Read the file." }],
};

type Opts = { claude?: boolean; limits?: Json; thinkingExpected?: boolean };
const executorSse = (frames: Uint8Array[], opts: Opts = {}) =>
  new KiroExecutor().transformEventStreamToSSE(new Response(body(frames)), MODEL, {
    ...(opts.claude ? { answerFormat: "claude" } : {}),
    limits: opts.limits ?? null,
    thinkingExpected: opts.thinkingExpected,
  });
const clientSse = async (frames: Uint8Array[], opts: Opts = {}) =>
  new Response(
    (executorSse(frames, opts).body as ReadableStream<Uint8Array>).pipeThrough(
      createSSEStream({
        targetFormat: "kiro",
        sourceFormat: "claude",
        provider: "kiro",
        model: MODEL,
        body: REQUEST,
      }) as never
    )
  ).text();
// What a Claude client ends with: the Message the events build, or the error event's message
// (an error event ends the answer as failed, whatever came before it).
async function asClient(sse: string) {
  const events = sse
    .split("\n")
    .filter((l) => l.startsWith("data: {"))
    .map((l) => JSON.parse(l.slice(6)));
  const failure = events.find((e) => e.type === "error");
  if (failure) return { message: null, error: String(failure.error?.message || "error") };
  const message = parseSSEToClaudeResponse(sse, MODEL) as Json;
  return message ? { message, error: "" } : { message: null, error: "no message" };
}
// The blocks a Claude client ends with, as "kind:text" strings.
const blocksOf = (m: Json): string[] =>
  (m?.content || []).map((b: Json) =>
    b.type === "text"
      ? `text:${b.text}`
      : b.type === "tool_use"
        ? `tool:${b.name}`
        : b.type === "thinking"
          ? `thinking:${b.thinking}`
          : b.type
  );
// Every way a client can get the answer: Claude events streamed through the client pipeline and
// not streamed, OpenAI chunks streamed through the pipeline to a Claude client and not streamed
// (the OpenAI client's own Message).
async function allShapes(frames: Uint8Array[], opts: Opts = {}) {
  const direct = await asClient(await clientSse(frames, { ...opts, claude: true }));
  const viaOpenAI = await asClient(await clientSse(frames, { ...opts, claude: false }));
  const directNonStream = assembleKiroClaudeMessage(
    await executorSse(frames, { ...opts, claude: true }).text()
  ) as Json;
  const openai = parseSSEToOpenAIResponse(
    await executorSse(frames, { ...opts, claude: false }).text(),
    MODEL
  ) as Json;
  return { direct, viaOpenAI, directNonStream, openai };
}
const openaiText = (o: Json) => o?.choices?.[0]?.message?.content ?? null;
const openaiTools = (o: Json) => (o?.choices?.[0]?.message?.tool_calls || []).length;

// ---- the matcher ----------------------------------------------------------------------------------
{
  const could = [
    "",
    " ",
    "\n",
    "(",
    "(em",
    "(empty",
    "(empty)",
    " (empty)",
    "(empty) ",
    "(empty)\n",
  ];
  const room = KIRO_EMPTY_MARK_SPACE_LIMIT;
  could.push(" ".repeat(room) + "(empty)", "(empty)" + "\n".repeat(room), " ".repeat(room + 7));
  const not = [
    "(e x",
    "(empty).",
    "(empty) and",
    "Hello",
    "(Empty)",
    "x(empty)",
    "()",
    " ".repeat(room + 8),
    " ".repeat(room + 1) + "(empty)",
    "(empty)" + " ".repeat(room + 1),
  ];
  check(
    "the matcher holds every start of the mark (spaces around it too) and nothing else",
    could.every((t) => couldBeEmptyMark(t)) && not.every((t) => !couldBeEmptyMark(t)),
    JSON.stringify({
      held: could.filter((t) => !couldBeEmptyMark(t)),
      wrong: not.filter((t) => couldBeEmptyMark(t)),
    })
  );
}

// ---- a long run of spaces is not held back -------------------------------------------------------
{
  // Twenty frames of ten spaces, then text: the run stops being held once it is longer than the
  // mark with its space allowance, and every space and the text arrive, in every shape.
  const spaces = Array.from({ length: 20 }, () => " ".repeat(10));
  const frames = [...spaces.map(text), text("Hello"), ...closing()];
  const want = " ".repeat(200) + "Hello";
  const { direct, viaOpenAI, directNonStream, openai } = await allShapes(frames);
  check(
    "a long run of spaces before text: nothing is lost and the run is not held to its end",
    blocksOf(direct.message).join(" | ") === `text:${want}` &&
      blocksOf(viaOpenAI.message).join(" | ") === `text:${want}` &&
      blocksOf(directNonStream).join(" | ") === `text:${want}` &&
      // A non-streamed OpenAI message trims the text around the answer (it always has).
      openaiText(openai) === want.trim(),
    JSON.stringify({
      direct: blocksOf(direct.message).map((b: string) => b.length),
      viaOpenAI: blocksOf(viaOpenAI.message).map((b: string) => b.length),
      directNonStream: blocksOf(directNonStream).map((b: string) => b.length),
      openai: String(openaiText(openai) ?? "").length,
    })
  );
  // Streamed: the spaces reach the client before the answer ends (the first text event comes
  // before the event that carries "Hello").
  const sse = await clientSse(frames, { claude: true });
  const firstText = sse.indexOf('"text_delta"');
  const hello = sse.indexOf("Hello");
  check(
    "a long run of spaces streams before the answer ends",
    firstText !== -1 && hello !== -1 && firstText < hello,
    JSON.stringify({ firstText, hello })
  );
}

// ---- "(empty)" before a tool call ---------------------------------------------------------------
for (const [label, pieces] of [
  ["in one frame", ["(empty)"]],
  ["split over frames", ["(em", "pty", ")"]],
  ["with a line break after it", ["(empty)", "\n\n"]],
] as const) {
  const frames = [...pieces.map(text), ...tool(), ...closing("TOOL_USE")];
  const { direct, viaOpenAI, directNonStream, openai } = await allShapes(frames);
  check(
    `"(empty)" ${label} before a tool call: a Claude client gets only the tool call (direct and through OpenAI chunks, streamed)`,
    blocksOf(direct.message).join(" | ") === "tool:Read" &&
      blocksOf(viaOpenAI.message).join(" | ") === "tool:Read" &&
      direct.message?.stop_reason === "tool_use",
    JSON.stringify({ direct: blocksOf(direct.message), viaOpenAI: blocksOf(viaOpenAI.message) })
  );
  check(
    `"(empty)" ${label} before a tool call, not streamed: the Message has only the tool call; an OpenAI client gets no text and the tool call`,
    blocksOf(directNonStream).join(" | ") === "tool:Read" &&
      !openaiText(openai) &&
      openaiTools(openai) === 1,
    JSON.stringify({ message: blocksOf(directNonStream), openai: openaiText(openai) })
  );
}

// ---- "(empty)" after thinking, before a tool call ------------------------------------------------
{
  const frames = [
    thinking("Look at the file first."),
    signature("SIG"),
    text("(empty)"),
    ...tool(),
    ...closing("TOOL_USE"),
  ];
  const { direct, viaOpenAI } = await allShapes(frames);
  check(
    `thinking, "(empty)", a tool call: the client keeps the signed thinking and the tool call, no text`,
    blocksOf(direct.message).join(" | ") === "thinking:Look at the file first. | tool:Read" &&
      direct.message?.content?.[0]?.signature === "SIG" &&
      blocksOf(viaOpenAI.message).join(" | ") === "thinking:Look at the file first. | tool:Read",
    JSON.stringify({ direct: blocksOf(direct.message), viaOpenAI: blocksOf(viaOpenAI.message) })
  );
}

// ---- "(empty)" between two tool calls, and after the last one --------------------------------------
{
  const ID2 = "toolu_bdrk_01BBBBBBBBBBBBBBBBBBBBBBBB";
  const frames = [
    ...tool(),
    text("(empty)"),
    ...tool(ID2, "Grep"),
    text("(empty)"),
    ...closing("TOOL_USE"),
  ];
  const { direct, viaOpenAI, openai } = await allShapes(frames);
  check(
    `"(empty)" between two tool calls and after the last one: both tool calls, no text`,
    blocksOf(direct.message).join(" | ") === "tool:Read | tool:Grep" &&
      blocksOf(viaOpenAI.message).join(" | ") === "tool:Read | tool:Grep" &&
      !openaiText(openai) &&
      openaiTools(openai) === 2,
    JSON.stringify({ direct: blocksOf(direct.message), openai: openaiText(openai) })
  );
}

// ---- "(empty)" before real text -------------------------------------------------------------------
{
  const frames = [text("(empty)"), ...tool(), text("The file says hello."), ...closing()];
  const { direct, viaOpenAI } = await allShapes(frames);
  check(
    `"(empty)", a tool call, then real text: the real text is kept, the mark is not`,
    blocksOf(direct.message).join(" | ") === "tool:Read | text:The file says hello." &&
      blocksOf(viaOpenAI.message).join(" | ") === "tool:Read | text:The file says hello.",
    JSON.stringify({ direct: blocksOf(direct.message), viaOpenAI: blocksOf(viaOpenAI.message) })
  );
}

// ---- text that is not the mark --------------------------------------------------------------------
for (const [label, pieces, want] of [
  ["text that starts like the mark", ["(em", "ail sent)"], "(email sent)"],
  [
    "the mark with more text after it",
    ["(empty)", " was the old value"],
    "(empty) was the old value",
  ],
  ["the mark inside a sentence", ["The list is (empty) now."], "The list is (empty) now."],
  ["ordinary text", ["Reading ", "the file."], "Reading the file."],
] as const) {
  const frames = [...pieces.map(text), ...tool(), ...closing("TOOL_USE")];
  const { direct, viaOpenAI, directNonStream, openai } = await allShapes(frames);
  check(
    `${label}: kept in full in every shape`,
    blocksOf(direct.message).join(" | ") === `text:${want} | tool:Read` &&
      blocksOf(viaOpenAI.message).join(" | ") === `text:${want} | tool:Read` &&
      blocksOf(directNonStream).join(" | ") === `text:${want} | tool:Read` &&
      openaiText(openai) === want,
    JSON.stringify({ direct: blocksOf(direct.message), openai: openaiText(openai) })
  );
}

// ---- ordinary text is not delayed ---------------------------------------------------------------
{
  // The upstream holds everything after the first frame until the client has seen its text: a
  // reader that held ordinary text back would wait here until the time-out.
  let release: () => void = () => {};
  const released = new Promise<void>((r) => (release = r));
  const stream = new ReadableStream<Uint8Array>({
    async start(c) {
      c.enqueue(text("Hello"));
      await released;
      c.enqueue(text(" world"));
      for (const f of closing()) c.enqueue(f);
      c.close();
    },
  });
  const reader = (
    new KiroExecutor().transformEventStreamToSSE(new Response(stream), MODEL, {
      answerFormat: "claude",
    }).body as ReadableStream<Uint8Array>
  ).getReader();
  const dec = new TextDecoder();
  let seen = "";
  const firstText = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return false;
      seen += dec.decode(value);
      if (seen.includes('"text":"Hello"')) return true;
    }
  })();
  const timeout = new Promise<boolean>((r) => setTimeout(() => r(false), 2000));
  const early = await Promise.race([firstText, timeout]);
  release();
  await reader.cancel().catch(() => {});
  check("ordinary text goes out as it comes (the first piece before the next frame exists)", early);
}

// ---- an answer that is only the mark ------------------------------------------------------------
{
  const frames = [text("(empty)"), ...closing()];
  const { direct, viaOpenAI, openai } = await allShapes(frames);
  check(
    `an answer that is only "(empty)" keeps it (no content block would be an error for a Claude client)`,
    !direct.error &&
      blocksOf(direct.message).join(" | ") === "text:(empty)" &&
      !viaOpenAI.error &&
      openaiText(openai) === "(empty)",
    JSON.stringify({ direct: direct.error || blocksOf(direct.message), openai: openaiText(openai) })
  );
}

// ---- with the client's stop sequences and max_tokens --------------------------------------------
{
  const frames = [text("(emp"), text("ty)"), ...tool(), text("Done here END tail"), ...closing()];
  const { direct, viaOpenAI } = await allShapes(frames, { limits: { stop: ["END"] } });
  check(
    `with a stop sequence: "(empty)" is left out, the text stops before the stop sequence`,
    // (An answer with a tool call names no stop_sequence: the writers' own rule.)
    blocksOf(direct.message).join(" | ") === "tool:Read | text:Done here " &&
      blocksOf(viaOpenAI.message).join(" | ") === "tool:Read | text:Done here ",
    JSON.stringify({ direct: blocksOf(direct.message), viaOpenAI: blocksOf(viaOpenAI.message) })
  );
}

// ---- inline <thinking> ------------------------------------------------------------------------
{
  const frames = [
    text("<thinking>Check the file.</thinking>"),
    text("(empty)"),
    ...tool(),
    ...closing("TOOL_USE"),
  ];
  const { direct } = await allShapes(frames, { thinkingExpected: true });
  check(
    `inline thinking then "(empty)": the thinking and the tool call, no text`,
    blocksOf(direct.message).join(" | ") === "thinking:Check the file. | tool:Read",
    JSON.stringify(blocksOf(direct.message))
  );
}

if (failed > 0) process.exit(1);
