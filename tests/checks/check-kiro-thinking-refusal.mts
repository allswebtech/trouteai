// Every way a Kiro answer with thinking can end, for a Claude Messages client on the direct path,
// streamed and not streamed. Thinking reaches the client as Kiro sends it; the one signature that
// closes it is held while the attempt has shown only thinking. A REASONING_EXTRACTION refusal
// after thinking (the request carried TRouteAI's thinking line) is asked once more without the
// line, then of the fallback model once, and the new answer follows in the SAME message after the
// refused attempt's thinking block, which is closed without a signature. Any other refusal goes
// to the client as it is. A person who stops (Esc) in the first attempt, during the second ask or
// in the second attempt stops every Kiro request at once.
// Each answer goes through KiroExecutor.execute (fetch replaced by canned Kiro answers in the real
// wire shapes), the client stream pipeline (createSSEStream) and the Anthropic SDK's own stream
// reader; the non-streaming answer is the Message chatCore builds (parseNonStreamingSSEPayload).
// Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-kiro-thinking-refusal.mts
import Anthropic from "@anthropic-ai/sdk";

const write = (line: string) => process.stdout.write(`${line}\n`);
const logged: string[] = [];
for (const level of ["log", "info", "debug", "error"] as const) console[level] = () => {};
console.warn = (...args: unknown[]) => void logged.push(args.map(String).join(" "));

const { KiroExecutor } = await import("../../open-sse/executors/kiro.ts");
const { crc32 } = await import("../../open-sse/executors/kiro/eventstream.ts");
const { initTranslators } = await import("../../open-sse/translator/index.ts");
const { createSSEStream } = await import("../../open-sse/utils/stream.ts");
const { parseNonStreamingSSEPayload } =
  await import("../../open-sse/handlers/chatCore/nonStreamingSse.ts");
const { translateNonStreamingResponse } =
  await import("../../open-sse/handlers/responseTranslator.ts");
const { extractSSEErrorMessage } = await import("../../open-sse/handlers/sseParser.ts");

let failed = 0;
// The path a Claude client's answer takes: "direct" (Anthropic events from the executor) or
// "switch-off" (TROUTEAI_KIRO_CLAUDE_DIRECT=0: OpenAI chunks, then openai-to-claude). Every row of
// sections 1 to 4 runs on both; a check's name says which.
let PATH: "direct" | "switch-off" = "direct";
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  const named = /^[1-4]\. /.test(name) ? `[${PATH}] ${name}` : name;
  write(ok ? `PASS  ${named}` : `FAIL  ${named}${detail ? `  (${detail})` : ""}`);
};
setTimeout(() => {
  write("FAIL  the check finished within 60 s");
  process.exit(1);
}, 60_000).unref();
type Json = any;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- Kiro's frames, in the shapes the real service sends -----------------------------------------
const enc = new TextEncoder();
function frame(type: string, payload: unknown, messageType = "event"): Uint8Array {
  const headerBytes: number[] = [];
  const headers: Array<[string, string]> =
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
const pieces = (text: string, size: number) => text.match(new RegExp(`.{1,${size}}`, "gs")) || [];
// Thinking as reasoning events with ONE signature event at the end.
const thinking = (text: string, signature: string) => [
  ...pieces(text, 9).map((t) => frame("reasoningContentEvent", { text: t })),
  frame("reasoningContentEvent", { signature }),
];
const closing = (stopReason = "END_TURN") => [
  frame("metadataEvent", { stopReason }),
  frame("contextUsageEvent", { contextUsagePercentage: 2.5 }),
  frame("meteringEvent", { unit: "credit", unitPlural: "credits", usage: 0.12 }),
];
const text = (t: string) =>
  pieces(t, 4).map((p) => frame("assistantResponseEvent", { content: p }));
// A refusal ends with metadata and context usage, no metering event.
const refusal = (category: string) => [
  frame("metadataEvent", {
    stopReason: "CONTENT_FILTERED",
    stopDetails: {
      refusal: {
        category,
        explanation:
          "The selected model cannot continue this conversation. Please select a different model.",
      },
    },
  }),
  frame("contextUsageEvent", { contextUsagePercentage: 2.4 }),
];
const TOOL_ID = "toolu_bdrk_01AbCdEfGhIjKlMnOpQrStUv";
// A tool call as the real service sends it: a start frame WITHOUT input, input pieces, a stop
// frame; a tool called with no input gets start and stop only.
const toolCall = (name: string, input: string, id = TOOL_ID) => [
  frame("toolUseEvent", { name, toolUseId: id }),
  ...pieces(input, 5).map((p) => frame("toolUseEvent", { input: p, name, toolUseId: id })),
  frame("toolUseEvent", { name, stop: true, toolUseId: id }),
];
const HIGH_LOAD =
  "Encountered unexpectedly high load when processing the request, please try again.";
const exception = (type: string, message: string) => frame(type, { message }, "exception");

const A = "I read the request and weigh what it asks for. ".repeat(6);
const B = "Again, without the line: the request is clear. ".repeat(4);
const C = "The fallback model thinks it through. ".repeat(3);

// ---- a canned Kiro in place of fetch -------------------------------------------------------------
type Piece = { bytes: Uint8Array; waitMs?: number };
type Canned =
  | { frames: Uint8Array[]; pauseAfter?: number; pauseMs?: number; breakAtEnd?: boolean }
  | { status: number; json: Json }
  | { hang: true };
type Sent = {
  body: Json;
  signal: AbortSignal | null;
  // cancelled: its body was cancelled; aborted: its signal; ended: Kiro had sent all of it.
  state: { cancelled: boolean; aborted: boolean; ended: boolean };
};
function bodyOf(
  canned: { frames: Uint8Array[]; pauseAfter?: number; pauseMs?: number; breakAtEnd?: boolean },
  sent: Sent
) {
  const list: Piece[] = canned.frames.map((bytes, i) => ({
    bytes,
    waitMs: canned.pauseAfter !== undefined && i === canned.pauseAfter + 1 ? canned.pauseMs : 0,
  }));
  let next = 0;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      sent.signal?.addEventListener(
        "abort",
        () => {
          sent.state.aborted = true;
          try {
            controller.error(new DOMException("This operation was aborted", "AbortError"));
          } catch {
            // closed already
          }
        },
        { once: true }
      );
    },
    async pull(controller) {
      const piece = list[next++];
      if (!piece) {
        sent.state.ended = true;
        if (canned.breakAtEnd) return controller.error(new TypeError("terminated"));
        return controller.close();
      }
      if (piece.waitMs) await sleep(piece.waitMs);
      if (sent.state.cancelled || sent.state.aborted) return;
      controller.enqueue(piece.bytes);
    },
    cancel() {
      sent.state.cancelled = true;
    },
  });
}
const realFetch = globalThis.fetch;
async function withKiro<T>(answers: Canned[], fn: (sent: Sent[]) => Promise<T>): Promise<T> {
  const sent: Sent[] = [];
  globalThis.fetch = (async (_url: unknown, init: { body?: string; signal?: AbortSignal } = {}) => {
    if (init.signal?.aborted) throw new DOMException("This operation was aborted", "AbortError");
    const record: Sent = {
      body: JSON.parse(String(init.body || "{}")),
      signal: init.signal ?? null,
      state: { cancelled: false, aborted: false, ended: false },
    };
    sent.push(record);
    const canned = answers[sent.length - 1];
    if (!canned) throw new Error(`no answer for request ${sent.length}`);
    if ("hang" in canned) {
      return new Promise<Response>((_resolve, reject) => {
        const stop = () => {
          record.state.aborted = true;
          reject(new DOMException("This operation was aborted", "AbortError"));
        };
        if (!init.signal) return;
        init.signal.addEventListener("abort", stop, { once: true });
      });
    }
    if ("status" in canned) {
      return new Response(JSON.stringify(canned.json), {
        status: canned.status,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(bodyOf(canned, record), { status: 200 });
  }) as unknown as typeof fetch;
  try {
    return await fn(sent);
  } finally {
    globalThis.fetch = realFetch;
  }
}

await initTranslators();
const CREDENTIALS = {
  accessToken: "fake-kiro-access-token",
  providerSpecificData: {
    profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/FAKEPROFILE",
    authMethod: "builder-id",
  },
};
const QUIET = { debug() {}, info() {}, warn() {}, error() {} };
const DIRECTIVE =
  "<thinking_mode>enabled</thinking_mode><max_thinking_length>32000</max_thinking_length>";
// The Kiro request the Claude translator builds (`_answerFormat`), with or without the line.
function kiroBody(modelId: string, withDirective = true): Json {
  return {
    ...(PATH === "direct" ? { _answerFormat: "claude" } : {}),
    conversationState: {
      chatTriggerType: "MANUAL",
      conversationId: "c",
      currentMessage: {
        userInputMessage: {
          content: `${withDirective ? `${DIRECTIVE}\n\n` : ""}Why does the build fail?`,
          modelId,
          origin: "AI_EDITOR",
        },
      },
      history: [],
    },
    additionalModelRequestFields: {
      output_config: { effort: "high" },
      thinking: { type: "adaptive", display: "summarized" },
    },
  };
}
const execute = (
  modelId: string,
  body: Json,
  opts: { stream?: boolean; signal?: AbortSignal } = {}
) =>
  new KiroExecutor().execute({
    model: modelId,
    body: structuredClone(body),
    stream: opts.stream ?? true,
    credentials: CREDENTIALS,
    signal: opts.signal,
    log: QUIET,
    clientResponseFormat: "claude",
  } as never) as Promise<{ response: Response }>;
const clientStream = (response: Response, modelId: string, body: Json) =>
  (response.body as ReadableStream<Uint8Array>).pipeThrough(
    createSSEStream({
      targetFormat: "kiro",
      sourceFormat: "claude",
      provider: "kiro",
      model: modelId,
      body,
    }) as never
  ) as ReadableStream<Uint8Array>;

// ---- what the client gets ------------------------------------------------------------------------
type SseEvent = { event: string; data: Json };
const parseSse = (sse: string): SseEvent[] =>
  sse
    .split("\n\n")
    .map((block) => {
      const event = /^event: (.+)$/m.exec(block)?.[1];
      const data = /^data: (.+)$/m.exec(block)?.[1];
      return event && data ? { event, data: JSON.parse(data) } : null;
    })
    .filter((e): e is SseEvent => !!e);

// The Messages streaming rules this answer must keep: one message_start first, blocks started,
// written and stopped one after the other with indexes from 0, each delta of its block's kind, at
// most one signature in a thinking block and no thinking after it, nothing after message_stop or
// an error event.
function problemsOf(events: SseEvent[]): string[] {
  const p: string[] = [];
  let next = 0;
  let open: { index: number; type: string; signed: boolean } | null = null;
  let ended = "";
  for (const [i, { event, data }] of events.entries()) {
    if (event === "ping") continue;
    if (ended) p.push(`${event} after ${ended}`);
    if (i === 0 && event !== "message_start") p.push(`first event ${event}`);
    if (event === "message_start" && i !== 0) p.push("message_start not first");
    if (event === "content_block_start") {
      if (open) p.push(`block ${data.index} started while ${open.index} is open`);
      if (data.index !== next) p.push(`block index ${data.index} where ${next} comes next`);
      next = data.index + 1;
      open = { index: data.index, type: data.content_block?.type, signed: false };
    } else if (event === "content_block_delta") {
      const t = data.delta?.type;
      if (!open || open.index !== data.index) p.push(`delta for block ${data.index}, not open`);
      else if (open.type === "thinking") {
        if (t === "signature_delta") {
          if (open.signed) p.push(`a second signature in block ${data.index}`);
          open.signed = true;
        } else if (t === "thinking_delta") {
          if (open.signed) p.push(`thinking after the signature in block ${data.index}`);
        } else p.push(`${t} in thinking block ${data.index}`);
      } else if (open.type === "text" && t !== "text_delta") p.push(`${t} in text block`);
      else if (open.type === "tool_use" && t !== "input_json_delta") p.push(`${t} in tool block`);
    } else if (event === "content_block_stop") {
      if (!open || open.index !== data.index) p.push(`stop of block ${data.index}, not open`);
      open = null;
    } else if (event === "message_stop") {
      if (open) p.push(`message_stop while block ${open.index} is open`);
      ended = event;
    } else if (event === "error") {
      // An error can end the stream in the middle of a block, as the Messages API's own does.
      ended = event;
    }
  }
  if (!ended) p.push("no message_stop and no error at the end");
  return p;
}

async function sdkMessage(sse: string, modelId: string) {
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
    model: modelId,
    max_tokens: 4096,
    messages: [{ role: "user", content: "hi" }],
  });
  try {
    return { message: (await stream.finalMessage()) as Json, error: "" };
  } catch (e) {
    const err = e as { type?: string; message?: string };
    return { message: null, error: `${err.type ?? "error"}: ${err.message}` };
  }
}

// A Message as one line: each block with its text and whether it is signed, the stop.
function shape(message: Json): string {
  if (!message) return "no message";
  const blocks = (message.content as Json[]).map((b) => {
    if (b.type === "thinking")
      return `thinking(${b.signature ? `signed ${b.signature}` : "unsigned"}):${b.thinking.length}`;
    if (b.type === "text") return `text:${b.text}`;
    if (b.type === "tool_use") return `tool:${b.name} ${JSON.stringify(b.input)} ${b.id}`;
    return b.type;
  });
  const category = message.stop_details?.category ? ` ${message.stop_details.category}` : "";
  return `[${blocks.join(" | ")}] ${message.stop_reason}${category}`;
}
const thinkingShape = (t: string, signature = "") =>
  `thinking(${signature ? `signed ${signature}` : "unsigned"}):${t.length}`;

type Run = {
  status: number;
  streamed: string;
  notStreamed: string;
  problems: string[];
  sdkError: string;
  thinkingOrder: string;
  requests: Array<{ model: string; directive: boolean }>;
  http: string;
};
// One request streamed and the same answers once more not streamed.
async function both(modelId: string, body: Json, answers: () => Canned[]): Promise<Run> {
  const streamed = await withKiro(answers(), async (sent) => {
    const { response } = await execute(modelId, body);
    if (!response.ok) {
      return { status: response.status, sse: "", http: await response.text(), sent };
    }
    const sse = await new Response(clientStream(response, modelId, body)).text();
    return { status: response.status, sse, http: "", sent };
  });
  const notStreamed = await withKiro(answers(), async () => {
    const { response } = await execute(modelId, body, { stream: false });
    if (!response.ok) return `HTTP ${response.status}`;
    const raw = await response.text();
    // As chatCore does (nonStreamingResponseParse.ts): a Kiro answer with an error is an error.
    if (extractSSEErrorMessage(raw)) return "no message (an error answer)";
    const parsed = parseNonStreamingSSEPayload(raw, "kiro", modelId);
    if (!parsed) return "no message (an error answer)";
    // As chatCore does: a payload in another format is translated to the client's.
    return shape(
      parsed.format === "claude"
        ? parsed.body
        : translateNonStreamingResponse(parsed.body, parsed.format, "claude")
    );
  });
  const events = parseSse(streamed.sse);
  const sdk = streamed.sse ? await sdkMessage(streamed.sse, modelId) : { message: null, error: "" };
  return {
    status: streamed.status,
    streamed: streamed.sse
      ? sdk.message
        ? shape(sdk.message)
        : sdk.error
      : `HTTP ${streamed.status}`,
    notStreamed,
    problems: streamed.sse ? problemsOf(events) : [],
    sdkError: sdk.error,
    // The kinds of deltas in order, each run as one letter: T thinking, S signature, x text, j input.
    thinkingOrder: events
      .filter((e) => e.event === "content_block_delta")
      .map(
        (e) =>
          ({ thinking_delta: "T", signature_delta: "S", text_delta: "x" })[
            e.data.delta.type as string
          ] ?? "j"
      )
      .join("")
      .replace(/(.)\1+/g, "$1"),
    requests: streamed.sent.map((s) => ({
      model: s.body?.conversationState?.currentMessage?.userInputMessage?.modelId,
      directive: String(
        s.body?.conversationState?.currentMessage?.userInputMessage?.content
      ).includes("<thinking_mode>"),
    })),
    http: streamed.http,
  };
}
const models = (r: Run) =>
  r.requests.map((q) => `${q.model}${q.directive ? "+line" : ""}`).join(",");
// The non-streamed Message on the switch-off path is the OpenAI body translated (as in 1.1.4):
// one reasoning text, so only the last attempt's thinking with its signature (the dropped
// attempts' thinking is left out, sseParser.ts), and its last space trimmed (as in 1.1.4).
const switchOffMessage = (expected: string) =>
  expected
    .replace(/thinking\(unsigned\):\d+ \| /g, "")
    .replace(
      /thinking\(signed ([^)]+)\):(\d+)/g,
      (_m, sig, n) => `thinking(signed ${sig}):${Number(n) - 1}`
    );
// On the switch-off path openai-to-claude keeps every tool block open until the answer ends (an
// OpenAI stream may interleave tool calls), so several tool calls overlap there, as in 1.1.4; the
// SDK's reader builds the same Message. That is the only order problem allowed there.
const OVERLAP =
  /^(block \d+ started while \d+ is open|delta for block \d+, not open|stop of block \d+, not open)$/;
const row = (name: string, r: Run, streamed: string, ok: boolean, given?: string) => {
  const notStreamed = given ?? (PATH === "switch-off" ? switchOffMessage(streamed) : streamed);
  const problems = r.problems.filter((p) => PATH !== "switch-off" || !OVERLAP.test(p));
  return check(
    name,
    ok && r.streamed === streamed && r.notStreamed === notStreamed && problems.length === 0,
    JSON.stringify({
      streamed: r.streamed,
      notStreamed: r.notStreamed,
      problems: r.problems.slice(0, 3),
      requests: models(r),
      http: r.http.slice(0, 120),
    })
  );
};

const OPUS = "claude-opus-5.5";
const FALLBACK = "claude-opus-4.8";
const HAIKU = "claude-haiku-5.5";
const answerWith = (thought: string, signature: string, words: string): Canned => ({
  frames: [...thinking(thought, signature), ...text(words), ...closing()],
});
const refusedAfter = (
  thought: string,
  signature: string,
  category = "REASONING_EXTRACTION"
): Canned => ({
  frames: [...thinking(thought, signature), ...refusal(category)],
});
const busy: Canned = {
  status: 429,
  json: { message: "Too many requests, please wait before trying again.", reason: "THROTTLING" },
};

for (const path of ["direct", "switch-off"] as const) {
  PATH = path;
  // ---- 1. answers that end normally ----------------------------------------------------------------
  {
    const r = await both(OPUS, kiroBody(OPUS), () => [
      answerWith(A, "SIG-A", "The import is wrong."),
    ]);
    row(
      "1. thinking, signature, text, END_TURN: one signed thinking block and the text, end_turn; the signature comes just before the text, one request",
      r,
      `[${thinkingShape(A, "SIG-A")} | text:The import is wrong.] end_turn`,
      r.thinkingOrder === "TSx" && r.requests.length === 1
    );
  }
  {
    const r = await both(OPUS, kiroBody(OPUS), () => [
      { frames: [...thinking(A, "SIG-A"), ...closing()] },
    ]);
    row(
      "1. thinking only, then END_TURN: one signed thinking block, end_turn (the signature is released at the stop)",
      r,
      `[${thinkingShape(A, "SIG-A")}] end_turn`,
      r.requests.length === 1
    );
  }
  {
    const r = await both(OPUS, kiroBody(OPUS), () => [
      {
        frames: [
          ...thinking(A, "SIG-A"),
          ...toolCall("Read", '{"file_path":"/src/a.ts"}'),
          ...closing("TOOL_USE"),
        ],
      },
    ]);
    row(
      "1. thinking, signature, a tool call (start frame without input, input pieces, stop frame): signed thinking, then the tool call with Kiro's id, tool_use",
      r,
      `[${thinkingShape(A, "SIG-A")} | tool:Read {"file_path":"/src/a.ts"} ${TOOL_ID}] tool_use`,
      r.requests.length === 1
    );
  }

  {
    const r = await both(OPUS, kiroBody(OPUS), () => [
      {
        frames: [...thinking(A, "SIG-A"), ...thinking(B, "SIG-B"), ...text("Both."), ...closing()],
      },
    ]);
    row(
      "1. two thinking segments, each with its signature: two thinking blocks, each signed by its own (never thinking after a signature in one block)",
      r,
      `[${thinkingShape(A, "SIG-A")} | ${thinkingShape(B, "SIG-B")} | text:Both.] end_turn`,
      r.thinkingOrder === "TSTSx",
      // Not streamed on the switch-off path one Message holds one reasoning text (as in 1.1.4):
      // both texts joined with the last signature.
      PATH === "switch-off"
        ? `[thinking(signed SIG-B):${A.length + B.length - 1} | text:Both.] end_turn`
        : undefined
    );
  }

  {
    const ID2 = "toolu_bdrk_01ZyXwVuTsRqPoNmLkJiHgFe";
    const ID3 = "toolu_bdrk_01QqQqQqQqQqQqQqQqQqQqQq";
    const r = await both(OPUS, kiroBody(OPUS), () => [
      {
        frames: [
          ...thinking(A, "SIG-A"),
          ...text("Three calls."),
          ...toolCall("Read", '{"file_path":"/src/a.ts"}'),
          ...toolCall("Bash", '{"command":"npm test","description":"Run the tests"}', ID2),
          ...toolCall("TodoRead", "", ID3),
          ...closing("TOOL_USE"),
        ],
      },
    ]);
    row(
      "1. several tool calls one after the other, the last with no input (start and stop only): each whole with Kiro's id, the one without input gets {}",
      r,
      `[${thinkingShape(A, "SIG-A")} | text:Three calls. | tool:Read {"file_path":"/src/a.ts"} ${TOOL_ID} | tool:Bash {"command":"npm test","description":"Run the tests"} ${ID2} | tool:TodoRead {} ${ID3}] tool_use`,
      r.requests.length === 1
    );
  }

  // ---- 2. REASONING_EXTRACTION after thinking: asked again in the same message ---------------------
  {
    const r = await both(OPUS, kiroBody(OPUS), () => [
      refusedAfter(A, "SIG-A"),
      answerWith(B, "SIG-B", "Fixed."),
    ]);
    row(
      "2. REASONING_EXTRACTION after thinking: asked once more of the same model without the line; the client gets the refused attempt's thinking unsigned, then the new attempt's signed thinking and text in the same message, end_turn",
      r,
      `[${thinkingShape(A)} | ${thinkingShape(B, "SIG-B")} | text:Fixed.] end_turn`,
      models(r) === `${OPUS}+line,${OPUS}` && !r.problems.length
    );
  }
  {
    const r = await both(OPUS, kiroBody(OPUS), () => [
      refusedAfter(A, "SIG-A"),
      refusedAfter(B, "SIG-B"),
      answerWith(C, "SIG-C", "From the fallback."),
    ]);
    row(
      "2. refused again without the line: the fallback model once (without the line); both refused attempts' thinking unsigned, then the fallback's answer, one message",
      r,
      `[${thinkingShape(A)} | ${thinkingShape(B)} | ${thinkingShape(C, "SIG-C")} | text:From the fallback.] end_turn`,
      models(r) === `${OPUS}+line,${OPUS},${FALLBACK}`
    );
  }
  {
    const r = await both(OPUS, kiroBody(OPUS), () => [
      refusedAfter(A, "SIG-A"),
      busy,
      answerWith(C, "SIG-C", "From the fallback."),
    ]);
    row(
      "2. the ask without the line cannot be made (429): the fallback model answers in the same message",
      r,
      `[${thinkingShape(A)} | ${thinkingShape(C, "SIG-C")} | text:From the fallback.] end_turn`,
      models(r) === `${OPUS}+line,${OPUS},${FALLBACK}`
    );
  }
  {
    const r = await both(HAIKU, kiroBody(HAIKU), () => [refusedAfter(A, "SIG-A"), busy]);
    row(
      "2. the ask without the line cannot be made and the model has no fallback: the refusal is passed on with its thinking signed, two requests",
      r,
      `[${thinkingShape(A, "SIG-A")}] refusal reasoning_extraction`,
      models(r) === `${HAIKU}+line,${HAIKU}`
    );
  }
  {
    const r = await both(HAIKU, kiroBody(HAIKU), () => [
      refusedAfter(A, "SIG-A"),
      refusedAfter(B, "SIG-B"),
    ]);
    row(
      "2. refused again and no fallback: the first attempt's thinking unsigned, the second's signed, the refusal passed on",
      r,
      `[${thinkingShape(A)} | ${thinkingShape(B, "SIG-B")}] refusal reasoning_extraction`,
      models(r) === `${HAIKU}+line,${HAIKU}`
    );
  }
  {
    const r = await both(OPUS, kiroBody(OPUS), () => [
      refusedAfter(A, "SIG-A"),
      refusedAfter(B, "SIG-B"),
      refusedAfter(C, "SIG-C", "CYBER"),
    ]);
    row(
      "2. the fallback refuses too: its refusal is passed on (its thinking signed), no fourth request",
      r,
      `[${thinkingShape(A)} | ${thinkingShape(B)} | ${thinkingShape(C, "SIG-C")}] refusal cyber`,
      models(r) === `${OPUS}+line,${OPUS},${FALLBACK}`
    );
  }
  {
    const r = await both(OPUS, kiroBody(OPUS), () => [
      refusedAfter(A, "SIG-A"),
      { frames: [exception("ThrottlingException", HIGH_LOAD)] },
      answerWith(B, "SIG-B", "Fixed."),
    ]);
    row(
      "2. the second ask's answer fails before any content: asked once more as it was sent (without the line), the answer follows in the same message",
      r,
      `[${thinkingShape(A)} | ${thinkingShape(B, "SIG-B")} | text:Fixed.] end_turn`,
      models(r) === `${OPUS}+line,${OPUS},${OPUS}`
    );
  }
  {
    const r = await both(OPUS, kiroBody(OPUS), () => [
      refusedAfter(A, "SIG-A"),
      { frames: [...thinking(B, "SIG-B")] },
      answerWith(C, "SIG-C", "Fixed."),
    ]);
    row(
      "2. the second ask's answer is cut after its thinking: asked once more as it was sent, the answer follows in the same message",
      r,
      `[${thinkingShape(A)} | ${thinkingShape(B)} | ${thinkingShape(C, "SIG-C")} | text:Fixed.] end_turn`,
      models(r) === `${OPUS}+line,${OPUS},${OPUS}`
    );
  }

  {
    // Whitespace between the signature and the refusal is no answer part: it neither releases the
    // signature nor stops the second ask, so no signed block stands before the dropped attempt.
    const r = await both(OPUS, kiroBody(OPUS), () => [
      { frames: [...thinking(A, "SIG-A"), ...text("\n\n"), ...refusal("REASONING_EXTRACTION")] },
      answerWith(B, "SIG-B", "Fixed."),
    ]);
    row(
      "2. whitespace text after the thinking, then REASONING_EXTRACTION: still asked again; the first block stays unsigned",
      r,
      `[${thinkingShape(A)} | ${thinkingShape(B, "SIG-B")} | text:Fixed.] end_turn`,
      models(r) === `${OPUS}+line,${OPUS}`
    );
  }
  {
    // Whitespace before the first text still reaches the client in front of it (rule of 1.1.3).
    const r = await both(OPUS, kiroBody(OPUS), () => [
      { frames: [...thinking(A, "SIG-A"), ...text("\n\nDone."), ...closing()] },
    ]);
    row(
      "2. whitespace then text after the thinking: the signature is released before the text, the spaces kept in front of it",
      r,
      `[${thinkingShape(A, "SIG-A")} | text:\n\nDone.] end_turn`,
      r.requests.length === 1,
      // Not streamed on the switch-off path the text is trimmed (as in 1.1.4).
      PATH === "switch-off"
        ? `[thinking(signed SIG-A):${A.length - 1} | text:Done.] end_turn`
        : undefined
    );
  }

  // ---- 3. refusals passed on as they are -------------------------------------------------------------
  {
    const r = await both(OPUS, kiroBody(OPUS), () => [refusedAfter(A, "SIG-A", "CYBER")]);
    row(
      "3. another category after thinking: passed on with the thinking signed, one request",
      r,
      `[${thinkingShape(A, "SIG-A")}] refusal cyber`,
      r.requests.length === 1
    );
  }
  {
    const r = await both(OPUS, kiroBody(OPUS, false), () => [refusedAfter(A, "SIG-A")]);
    row(
      "3. REASONING_EXTRACTION after thinking of a request without the thinking line: passed on, one request",
      r,
      `[${thinkingShape(A, "SIG-A")}] refusal reasoning_extraction`,
      r.requests.length === 1
    );
  }
  {
    const r = await both(OPUS, kiroBody(OPUS), () => [
      {
        frames: [...thinking(A, "SIG-A"), ...text("Partial."), ...refusal("REASONING_EXTRACTION")],
      },
    ]);
    row(
      "3. a refusal after visible text: passed on, the text kept, one request",
      r,
      `[${thinkingShape(A, "SIG-A")} | text:Partial.] refusal reasoning_extraction`,
      r.requests.length === 1
    );
  }
  {
    // The shape of the refusals seen live: thinking, a whole tool call, then the refusal. The
    // tool call reached the client, so it is passed on, and the gateway says so in one line. The
    // direct path stops with refusal (the Messages API rule); the OpenAI chunks of the switched-off
    // path keep tool_calls, as they did.
    logged.length = 0;
    const r = await both(OPUS, kiroBody(OPUS), () => [
      {
        frames: [
          ...thinking(A, "SIG-A"),
          ...toolCall("Read", '{"file_path":"/src/a.ts"}'),
          ...refusal("REASONING_EXTRACTION"),
        ],
      },
    ]);
    row(
      "3. a refusal after a whole tool call: passed on, the call kept, one request",
      r,
      `[${thinkingShape(A, "SIG-A")} | tool:Read {"file_path":"/src/a.ts"} ${TOOL_ID}] ${PATH === "direct" ? "refusal reasoning_extraction" : "tool_use"}`,
      r.requests.length === 1
    );
    const said = logged.filter((l) => l.includes("refused after its answer began"));
    check(
      `[${PATH}] 3. a refusal after a tool call is logged with its category and calls`,
      said.length === 2 && said.every((l) => /REASONING_EXTRACTION, tool calls 1\); passed on/.test(l)),
      said.join(" | ") || "no line"
    );
  }
  {
    const r = await both(OPUS, kiroBody(OPUS), () => [
      { frames: refusal("CYBER") },
      answerWith(C, "SIG-C", "From the fallback."),
    ]);
    row(
      "3. a refusal before any output: the fallback model answers (as before)",
      r,
      `[${thinkingShape(C, "SIG-C")} | text:From the fallback.] end_turn`,
      models(r) === `${OPUS}+line,${FALLBACK}+line`
    );
  }
  {
    const r = await both(HAIKU, kiroBody(HAIKU), () => [{ frames: refusal("CYBER") }]);
    row(
      "3. a refusal before any output, no fallback: an empty message that stops with refusal",
      r,
      "[] refusal cyber",
      r.requests.length === 1
    );
  }

  // ---- 4. failures ----------------------------------------------------------------------------------
  {
    const r = await both(OPUS, kiroBody(OPUS), () => [
      {
        frames: [
          exception("ThrottlingException", "Too many requests, please wait before trying again."),
        ],
      },
    ]);
    check(
      "4. an exception before any content: an HTTP error (another account or step can answer), streamed and not",
      r.status === 429 && r.streamed === "HTTP 429" && r.notStreamed === "HTTP 429",
      JSON.stringify({ streamed: r.streamed, notStreamed: r.notStreamed })
    );
  }
  // A failure while the attempt has shown only thinking (an exception such as "unexpectedly high
  // load", a cut without Kiro's closing frames, a connection that breaks) is asked once more as it
  // was sent, then of the fallback model; the person sees an error only when those fail too.
  const failures: Array<[string, () => Canned]> = [
    [
      "an exception",
      () => ({ frames: [...thinking(A, "SIG-A"), exception("ThrottlingException", HIGH_LOAD)] }),
    ],
    ["a cut without Kiro's closing frames", () => ({ frames: [...thinking(A, "SIG-A")] })],
    ["a connection that breaks", () => ({ frames: [...thinking(A, "SIG-A")], breakAtEnd: true })],
  ];
  for (const [what, failing] of failures) {
    const r = await both(OPUS, kiroBody(OPUS), () => [failing(), answerWith(B, "SIG-B", "Fixed.")]);
    row(
      `4. ${what} after thinking: asked once more as it was sent (with the line); the thinking shown stays unsigned and the answer follows in the same message`,
      r,
      `[${thinkingShape(A)} | ${thinkingShape(B, "SIG-B")} | text:Fixed.] end_turn`,
      models(r) === `${OPUS}+line,${OPUS}+line`
    );
  }
  {
    const r = await both(OPUS, kiroBody(OPUS), () => [
      { frames: [...thinking(A, "SIG-A"), exception("ThrottlingException", HIGH_LOAD)] },
      { frames: [...thinking(B, "SIG-B")] },
      answerWith(C, "SIG-C", "From the fallback."),
    ]);
    row(
      "4. the ask once more fails after thinking too: the fallback model answers in the same message",
      r,
      `[${thinkingShape(A)} | ${thinkingShape(B)} | ${thinkingShape(C, "SIG-C")} | text:From the fallback.] end_turn`,
      models(r) === `${OPUS}+line,${OPUS}+line,${FALLBACK}+line`
    );
  }
  {
    const r = await both(OPUS, kiroBody(OPUS), () => [
      { frames: [...thinking(A, "SIG-A"), exception("ThrottlingException", HIGH_LOAD)] },
      busy,
      answerWith(C, "SIG-C", "From the fallback."),
    ]);
    row(
      "4. the ask once more cannot be made (429): the fallback model answers in the same message",
      r,
      `[${thinkingShape(A)} | ${thinkingShape(C, "SIG-C")} | text:From the fallback.] end_turn`,
      models(r) === `${OPUS}+line,${OPUS}+line,${FALLBACK}+line`
    );
  }
  {
    const r = await both(HAIKU, kiroBody(HAIKU), () => [
      { frames: [...thinking(A, "SIG-A"), exception("ThrottlingException", HIGH_LOAD)] },
      { frames: [...thinking(B, "SIG-B"), exception("InternalServerException", "boom")] },
    ]);
    check(
      "4. failed after thinking, failed again, no fallback: the second failure reaches the client as an error event after both attempts' thinking, never a stop",
      r.status === 200 &&
        /^api_error/.test(r.sdkError) &&
        r.notStreamed === "no message (an error answer)" &&
        r.problems.length === 0 &&
        models(r) === `${HAIKU}+line,${HAIKU}+line`,
      JSON.stringify({ streamed: r.streamed, notStreamed: r.notStreamed, problems: r.problems })
    );
  }
  {
    const r = await both(OPUS, kiroBody(OPUS), () => [
      {
        frames: [
          ...thinking(A, "SIG-A"),
          ...text("Partial."),
          exception("ThrottlingException", HIGH_LOAD),
        ],
      },
    ]);
    check(
      "4. an exception after visible text: an error event (the text was shown), no other request",
      r.status === 200 &&
        /^rate_limit_error/.test(r.sdkError) &&
        r.problems.length === 0 &&
        r.requests.length === 1,
      JSON.stringify({ streamed: r.streamed, problems: r.problems, requests: models(r) })
    );
  }
}
PATH = "direct";

// ---- 5. the person stops (Esc) ----------------------------------------------------------------------
// The client's stream is cancelled (its reader), and separately the request's signal aborts (as
// chatCore's stream controller does when the client's request ends).
type Stop = "reader" | "signal";
async function stopRun(
  answers: Canned[],
  readUntil: string,
  how: Stop,
  beforeStop: (sent: Sent[]) => Promise<void> = async () => {}
) {
  return withKiro(answers, async (sent) => {
    const request = new AbortController();
    const { response } = await execute(OPUS, kiroBody(OPUS), { signal: request.signal });
    const reader = clientStream(response, OPUS, kiroBody(OPUS)).getReader();
    const dec = new TextDecoder();
    let seen = "";
    while (!seen.includes(readUntil)) {
      const { done, value } = await reader.read();
      if (done) break;
      seen += dec.decode(value, { stream: true });
    }
    const reached = seen.includes(readUntil);
    await beforeStop(sent);
    const t0 = Date.now();
    if (how === "reader") await reader.cancel("the person stopped");
    else request.abort();
    // The rest of the stream ends at once (a read that errors ends it too).
    if (how === "signal") {
      for (;;) {
        const { done } = await reader.read().catch(() => ({ done: true }));
        if (done) break;
      }
    }
    await sleep(100);
    const requestsAtStop = sent.length;
    await sleep(400);
    return {
      status: response.status,
      reached,
      endedInMs: Date.now() - t0 - 500,
      requests: sent.length,
      requestsAtStop,
      // Every Kiro request is over: stopped by the gateway, or (a refused attempt) sent whole.
      stopped: sent.map(
        (s) => s.state.cancelled || s.state.aborted || !!s.signal?.aborted || s.state.ended
      ),
      lastStopped: !!sent.length && !sent[sent.length - 1].state.ended,
    };
  });
}
const longThinking = (thought: string): Canned => ({
  frames: [...thinking(thought, "SIG"), ...text("never reached"), ...closing()],
  pauseAfter: 1,
  pauseMs: 20_000,
});
for (const how of ["reader", "signal"] as Stop[]) {
  const first = await stopRun([longThinking(A)], A.slice(0, 9), how);
  check(
    `5. stopped (${how}) in the first attempt while Kiro thinks: the client had the thinking, Kiro's answer is stopped at once, no other request`,
    first.reached &&
      first.status === 200 &&
      first.stopped.every(Boolean) &&
      first.lastStopped &&
      first.requests === 1,
    JSON.stringify(first)
  );
  const during = await stopRun(
    [refusedAfter(A, "SIG-A"), { hang: true }],
    A.slice(0, 9),
    how,
    async (sent) => {
      for (let i = 0; i < 100 && sent.length < 2; i++) await sleep(10);
    }
  );
  check(
    `5. stopped (${how}) during the second ask (Kiro has not answered it yet): that request is aborted, the first answer's body is closed, no fallback is asked`,
    during.reached && during.requests === 2 && during.stopped.every(Boolean) && during.lastStopped,
    JSON.stringify(during)
  );
  const second = await stopRun([refusedAfter(A, "SIG-A"), longThinking(B)], B.slice(0, 9), how);
  check(
    `5. stopped (${how}) in the second attempt while it thinks: its answer is stopped at once, no fallback is asked`,
    second.reached && second.requests === 2 && second.stopped.every(Boolean) && second.lastStopped,
    JSON.stringify(second)
  );
}

// ---- 6. an OpenAI-format client on a Kiro model ----------------------------------------------------
// Its answer is OpenAI chunks; reasoning streams as it comes too, and an attempt asked again is
// continued in the same stream. An OpenAI client keeps one reasoning text, so after a dropped
// attempt the next signature (which signs only the new thinking) is left out.
async function openAIRun(answers: Canned[]) {
  return withKiro(answers, async (sent) => {
    const body = kiroBody(OPUS);
    delete body._answerFormat;
    const { response } = (await new KiroExecutor().execute({
      model: OPUS,
      body,
      stream: true,
      credentials: CREDENTIALS,
      log: QUIET,
    } as never)) as { response: Response };
    const sse = await response.text();
    let reasoning = "";
    let signature = "";
    let content = "";
    let finish = "";
    for (const line of sse.split("\n")) {
      if (!line.startsWith("data: {")) continue;
      const choice = JSON.parse(line.slice(6)).choices?.[0];
      reasoning += choice?.delta?.reasoning_content ?? "";
      signature += choice?.delta?.reasoning_signature ?? "";
      content += choice?.delta?.content ?? "";
      if (choice?.finish_reason) finish = choice.finish_reason;
    }
    return {
      status: response.status,
      reasoning,
      signature,
      content,
      finish,
      marker: sse.includes("reasoning_block_end"),
      done: sse.trimEnd().endsWith("data: [DONE]"),
      requests: sent.length,
    };
  });
}
{
  const plain = await openAIRun([answerWith(A, "SIG-A", "Fixed.")]);
  check(
    "6. OpenAI client, a normal answer: the reasoning, its signature, the text, stop",
    plain.reasoning === A &&
      plain.signature === "SIG-A" &&
      plain.content === "Fixed." &&
      plain.finish === "stop" &&
      plain.done &&
      plain.requests === 1,
    JSON.stringify({ ...plain, reasoning: plain.reasoning.length })
  );
  const again = await openAIRun([refusedAfter(A, "SIG-A"), answerWith(B, "SIG-B", "Fixed.")]);
  check(
    "6. OpenAI client, REASONING_EXTRACTION after thinking: asked again in the same stream; the reasoning of both attempts, no signature (none signs the joined text), the text, stop",
    again.reasoning === A + B &&
      again.signature === "" &&
      again.content === "Fixed." &&
      again.finish === "stop" &&
      again.done &&
      !again.marker &&
      again.requests === 2,
    JSON.stringify({ ...again, reasoning: again.reasoning.length })
  );
  const failedOnce = await openAIRun([
    { frames: [...thinking(A, "SIG-A"), exception("ThrottlingException", HIGH_LOAD)] },
    answerWith(B, "SIG-B", "Fixed."),
  ]);
  check(
    "6. OpenAI client, an exception after thinking: asked once more in the same stream, the answer, stop",
    failedOnce.reasoning === A + B &&
      failedOnce.signature === "" &&
      failedOnce.content === "Fixed." &&
      failedOnce.finish === "stop" &&
      failedOnce.requests === 2,
    JSON.stringify({ ...failedOnce, reasoning: failedOnce.reasoning.length })
  );
}

if (failed) process.exitCode = 1;
