// Edges of a Kiro answer that a client must get right: a cut by the client's max_tokens never
// splits a surrogate pair; text held back as a possible stop sequence comes out before a later
// tool call, not after it; with no context share from Kiro the final usage keeps the input
// estimate (streamed: message_start's; not streamed: the request's), never input 0; a frame with
// a wrong checksum is an error, not a frame left out; the fallback model's answer is looked at
// like the first (a failure before its content is an HTTP error). Fake data only; no network.
// Run from the repository root:
//   sh tests/checks/run.sh check-kiro-answer-edges.mts
import Anthropic from "@anthropic-ai/sdk";

for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { KiroExecutor } = await import("../../open-sse/executors/kiro.ts");
const { crc32 } = await import("../../open-sse/executors/kiro/eventstream.ts");
const { initTranslators } = await import("../../open-sse/translator/index.ts");
const { createSSEStream } = await import("../../open-sse/utils/stream.ts");
const { assembleKiroClaudeMessage } =
  await import("../../open-sse/translator/response/kiro-to-claude.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
type Json = any;

const enc = new TextEncoder();
function frame(type: string, payload: unknown, messageType = "event"): Uint8Array {
  const headerBytes: number[] = [];
  const headers =
    messageType === "exception"
      ? [
          [":message-type", "exception"],
          [":exception-type", type],
          [":content-type", "application/json"],
        ]
      : [
          [":message-type", "event"],
          [":content-type", "application/json"],
          [":event-type", type],
        ];
  for (const [name, value] of headers) {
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
// The same frame with its prelude checksum wrong.
const damaged = (bytes: Uint8Array) => {
  const out = bytes.slice();
  out[8] ^= 0xff;
  return out;
};
const text = (t: string) => frame("assistantResponseEvent", { content: t });
const closing = (stopReason = "END_TURN", share = true) => [
  frame("metadataEvent", { stopReason }),
  ...(share ? [frame("contextUsageEvent", { contextUsagePercentage: 1 })] : []),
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
  max_tokens: 100,
  messages: [{ role: "user", content: "Tell me about the build. ".repeat(40) }],
};

type Opts = { claude?: boolean; limits?: Json; inputEstimate?: () => number };
const executorSse = (frames: Uint8Array[], opts: Opts = {}) =>
  new KiroExecutor().transformEventStreamToSSE(new Response(body(frames)), MODEL, {
    ...(opts.claude ? { answerFormat: "claude" } : {}),
    limits: opts.limits ?? null,
    inputEstimate: opts.inputEstimate,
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
async function sdk(sse: string) {
  const client = new Anthropic({
    apiKey: "test",
    baseURL: "http://127.0.0.1:1",
    maxRetries: 0,
    fetch: (async () =>
      new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })) as never,
  });
  const stream = client.messages.stream({
    model: MODEL,
    max_tokens: 100,
    messages: REQUEST.messages as never,
  });
  try {
    return { message: (await stream.finalMessage()) as Json, error: "" };
  } catch (e) {
    return { message: null, error: String((e as Error)?.message || e) };
  }
}
const textOf = (m: Json) =>
  (m?.content || [])
    .filter((b: Json) => b.type === "text")
    .map((b: Json) => b.text)
    .join("");
const loneSurrogate = (s: string) =>
  /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s);

// ---- max_tokens cut and surrogate pairs -----------------------------------------------------------
{
  // 20 tokens ~ 50 characters on Claude 5.x: the 50th character is the first half of an emoji.
  const words = "x".repeat(49) + "😀" + " and more text after the limit.";
  for (const claude of [true, false]) {
    const sse = await clientSse([text(words), ...closing()], { claude, limits: { maxTokens: 20 } });
    const { message } = await sdk(sse);
    const got = textOf(message);
    check(
      `${claude ? "direct" : "through OpenAI chunks"}: a max_tokens cut at an emoji never leaves half of it (the cut goes before it), stop max_tokens`,
      !!message &&
        !loneSurrogate(got) &&
        got === "x".repeat(49) &&
        message.stop_reason === "max_tokens",
      JSON.stringify({ got: got.slice(-4), stop: message?.stop_reason })
    );
  }
}

// ---- stop sequences: held text and a later tool call ----------------------------------------------
{
  const frames = [
    text("abc EN"),
    frame("toolUseEvent", { name: "Read", toolUseId: "toolu_bdrk_01AAAAAAAAAAAAAAAAAAAAAAAA" }),
    frame("toolUseEvent", {
      input: '{"file_path":"/a"}',
      name: "Read",
      toolUseId: "toolu_bdrk_01AAAAAAAAAAAAAAAAAAAAAAAA",
    }),
    frame("toolUseEvent", {
      name: "Read",
      stop: true,
      toolUseId: "toolu_bdrk_01AAAAAAAAAAAAAAAAAAAAAAAA",
    }),
    ...closing("TOOL_USE"),
  ];
  for (const claude of [true, false]) {
    const { message } = await sdk(await clientSse(frames, { claude, limits: { stop: ["END"] } }));
    const order = (message?.content || []).map((b: Json) =>
      b.type === "text" ? `text:${b.text}` : b.type === "tool_use" ? `tool:${b.name}` : b.type
    );
    check(
      `${claude ? "direct" : "through OpenAI chunks"}: text held back as a possible stop sequence ("EN" of "END") comes out before a later tool call, in one text block`,
      order.join(" | ") === "text:abc EN | tool:Read",
      order.join(" | ")
    );
  }
}

// ---- usage when Kiro reports no context share -----------------------------------------------------
{
  const frames = [text("Done."), ...closing("END_TURN", false)];
  const sse = await clientSse(frames, { claude: true, inputEstimate: () => 777 });
  const events = sse
    .split("\n")
    .filter((l) => l.startsWith("data: {"))
    .map((l) => JSON.parse(l.slice(6)));
  const start = events.find((e) => e.type === "message_start")?.message?.usage?.input_tokens;
  const delta = events.find((e) => e.type === "message_delta");
  const { message } = await sdk(sse);
  check(
    "streamed, no context share: the final usage keeps message_start's input estimate (not input 0), and the mark of an estimate does not reach the client",
    start > 0 &&
      delta?.usage?.input_tokens === start &&
      message?.usage?.input_tokens === start &&
      !sse.includes("_inputEstimated"),
    JSON.stringify({ start, end: delta?.usage?.input_tokens, sdk: message?.usage?.input_tokens })
  );
  const assembled = assembleKiroClaudeMessage(
    await executorSse(frames, { claude: true, inputEstimate: () => 777 }).text()
  ) as Json;
  check(
    "not streamed, no context share: the Message's input is the request's estimate, not 0",
    assembled?.usage?.input_tokens === 777,
    JSON.stringify(assembled?.usage)
  );
  const withShare = assembleKiroClaudeMessage(
    await executorSse([text("Done."), ...closing()], {
      claude: true,
      inputEstimate: () => 777,
    }).text()
  ) as Json;
  check(
    "with a context share the input comes from it, not from the estimate",
    withShare?.usage?.input_tokens > 0 && withShare?.usage?.input_tokens !== 777,
    JSON.stringify(withShare?.usage)
  );
}

// ---- a frame with a wrong checksum ----------------------------------------------------------------
{
  for (const claude of [true, false]) {
    const sse = await clientSse([text("a "), damaged(text("b ")), text("c"), ...closing()], {
      claude,
    });
    const { message, error } = await sdk(sse);
    check(
      `${claude ? "direct" : "through OpenAI chunks"}: a frame with a wrong checksum in the middle ends the answer with an error, never "a c" as if complete`,
      !message && /before it was complete/.test(error),
      JSON.stringify({ text: textOf(message), error: error.slice(0, 120) })
    );
  }
}

// ---- execute(): a damaged first frame, and the fallback model's answer --------------------------
const realFetch = globalThis.fetch;
async function execute(answers: Array<Uint8Array[] | { status: number; json: Json }>) {
  let i = 0;
  const sent: string[] = [];
  globalThis.fetch = (async (_u: unknown, init: { body?: string } = {}) => {
    sent.push(
      JSON.parse(String(init.body)).conversationState.currentMessage.userInputMessage.modelId
    );
    const a = answers[i++];
    if (!Array.isArray(a)) return new Response(JSON.stringify(a.json), { status: a.status });
    return new Response(body(a), { status: 200 });
  }) as never;
  try {
    const { response } = (await new KiroExecutor().execute({
      model: "claude-opus-5.5",
      body: {
        _answerFormat: "claude",
        conversationState: {
          chatTriggerType: "MANUAL",
          conversationId: "c",
          currentMessage: {
            userInputMessage: { content: "hi", modelId: "claude-opus-5.5", origin: "AI_EDITOR" },
          },
          history: [],
        },
      },
      stream: true,
      credentials: {
        accessToken: "t",
        providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:1:profile/X" },
      },
      log: { warn() {}, info() {}, debug() {}, error() {} },
      clientResponseFormat: "claude",
    } as never)) as { response: Response };
    return { status: response.status, text: await response.text(), sent };
  } finally {
    globalThis.fetch = realFetch;
  }
}
{
  const r = await execute([[damaged(text("Hello")), ...closing()]]);
  check(
    "a damaged first frame: an HTTP error before any content (another account or step can answer)",
    r.status === 502 && /damaged frame/.test(r.text),
    `${r.status} ${r.text.slice(0, 100)}`
  );
  const refusal = [
    frame("metadataEvent", {
      stopReason: "CONTENT_FILTERED",
      stopDetails: { refusal: { category: "CYBER", explanation: "no" } },
    }),
    frame("contextUsageEvent", { contextUsagePercentage: 1 }),
  ];
  const fb = await execute([
    refusal,
    [
      frame(
        "ThrottlingException",
        { message: "Too many requests, please wait before trying again." },
        "exception"
      ),
    ],
  ]);
  check(
    "a refusal before output, then the fallback model's answer fails before any content: an HTTP error (429), not an error inside a started answer",
    fb.status === 429 &&
      fb.sent.join(",") === "claude-opus-5.5,claude-opus-4.8" &&
      !fb.text.includes("message_start"),
    `${fb.status} ${fb.sent.join(",")} ${fb.text.slice(0, 80)}`
  );
}

if (failed) process.exitCode = 1;
