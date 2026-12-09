// What a Claude Messages client (Claude Code) gets from Kiro on the direct path when things go
// wrong or are slow, next to what the path through the OpenAI format gives. On the direct path the
// Claude translator marks the Kiro request (`_answerFormat: "claude"`) and the executor writes
// Anthropic events itself; with TROUTEAI_KIRO_CLAUDE_DIRECT=0 (and for every client that is not a
// Claude one) the executor writes OpenAI chunks, which the stream pipeline turns into Anthropic
// events for a Claude client. Covered, one numbered part each: Kiro errors before any content, a
// prompt Kiro finds too long, errors after content, refusals, the client going away, pings while
// Kiro is silent, and the switch between the paths. Fetch is replaced by canned Kiro answers
// (fake data, no network); the pieces chatCore and the /v1/messages route put around the executor
// are called directly. Run from the repository root:
//   sh tests/checks/run.sh check-kiro-claude-errors.mts
// or, printing every line:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json \
//     tests/checks/check-kiro-claude-errors.mts

const write = (line: string) => process.stdout.write(`${line}\n`);
// The code under test logs while it works (database set-up, stream and account notes), some of it
// while its modules load, so the console is quieted before they are imported below.
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
// chatCore's mid-answer heartbeat interval (SSE_HEARTBEAT_INTERVAL_MS, 15 s unless set) is read
// once, when config/constants.ts loads: a short one is set before anything is imported and the
// variable is put back right after (part 6).
const savedHeartbeatEnv = process.env.SSE_HEARTBEAT_INTERVAL_MS;
process.env.SSE_HEARTBEAT_INTERVAL_MS = "40";

const { KiroExecutor, kiroRefusalFallbackModel } = await import("../../open-sse/executors/kiro.ts");
const { crc32 } = await import("../../open-sse/executors/kiro/eventstream.ts");
const { initTranslators, translateRequest } = await import("../../open-sse/translator/index.ts");
const { assembleKiroClaudeMessage } =
  await import("../../open-sse/translator/response/kiro-to-claude.ts");
const { createSSEStream } = await import("../../open-sse/utils/stream.ts");
const { parseNonStreamingSSEPayload } =
  await import("../../open-sse/handlers/chatCore/nonStreamingSse.ts");
const { translateNonStreamingResponse } =
  await import("../../open-sse/handlers/responseTranslator.ts");
const { extractSSEErrorMessage } = await import("../../open-sse/handlers/sseParser.ts");
const { anthropicErrorTypeForStatus, toAnthropicErrorBody, withAnthropicErrorShape } =
  await import("../../src/shared/utils/anthropicErrorShape.ts");
const { createErrorResult, formatProviderError, parseUpstreamError } =
  await import("../../open-sse/utils/error.ts");
const { normalizeContextOverflowResponse } =
  await import("../../open-sse/utils/contextOverflowError.ts");
const { classifyProviderError } = await import("../../open-sse/services/errorClassifier.ts");
const { checkFallbackError } = await import("../../open-sse/services/accountFallback.ts");
const { isHighLoadAnswer } = await import("../../open-sse/services/combo/comboPredicates.ts");
const { getModelContextLimit } = await import("../../src/lib/modelCapabilities.ts");
const { createStreamController, pipeWithDisconnect } =
  await import("../../open-sse/utils/streamHandler.ts");
const { executeWithUpstreamStartTimeout } =
  await import("../../open-sse/handlers/chatCore/upstreamTimeouts.ts");
const { assembleStreamingPipeline } =
  await import("../../open-sse/handlers/chatCore/streamingPipeline.ts");
const { HEARTBEAT_SHAPES, shapeForClientFormat } =
  await import("../../open-sse/utils/sseHeartbeat.ts");
const { ANTHROPIC_PING_FRAME, withEarlyStreamKeepalive } =
  await import("../../open-sse/utils/earlyStreamKeepalive.ts");
const { SSE_HEARTBEAT_INTERVAL_MS } = await import("../../open-sse/config/constants.ts");
if (savedHeartbeatEnv === undefined) delete process.env.SSE_HEARTBEAT_INTERVAL_MS;
else process.env.SSE_HEARTBEAT_INTERVAL_MS = savedHeartbeatEnv;

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(ok ? `PASS  ${name}` : `FAIL  ${name}${detail ? `  (${detail})` : ""}`);
};
// A part that throws (the code under test answering in an unexpected shape) is a failure of its
// own; the parts after it still run.
async function part(name: string, run: () => Promise<void>) {
  try {
    await run();
  } catch (error) {
    check(`${name} ran to its end`, false, String((error as Error)?.stack || error).slice(0, 600));
  }
}
// A stream that never ends must fail the check, not hang it (run.sh allows a minute).
setTimeout(() => {
  write("FAIL  the check finished within 50 s");
  process.exit(1);
}, 50_000).unref();

// Requests and events are loose JSON here.
type Json = Record<string, any>;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const parseJson = (text: string): Json | null => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const MODEL = "claude-sonnet-5";
const CREDENTIALS = {
  accessToken: "fake-kiro-access-token",
  providerSpecificData: {
    profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/FAKEPROFILE",
    authMethod: "builder-id",
  },
};
const QUIET_LOG = { debug() {}, info() {}, warn() {}, error() {} };
const PING = 'event: ping\ndata: {"type":"ping"}\n\n';
const ANTHROPIC_ERROR_TYPES = new Set([
  "invalid_request_error",
  "authentication_error",
  "billing_error",
  "permission_error",
  "not_found_error",
  "request_too_large",
  "rate_limit_error",
  "api_error",
  "timeout_error",
  "overloaded_error",
]);

// ---- Kiro's answers: AWS event-stream frames ----------------------------------------------------
const enc = new TextEncoder();
// One frame: prelude (total length, headers length, CRC), string headers, JSON payload, CRC. An
// exception frame names its type in :exception-type, as Kiro's do.
function frame(type: string, payload: unknown, messageType = "event"): Uint8Array {
  const headerBytes: number[] = [];
  const headers: Array<[string, string]> = [
    [":message-type", messageType],
    [":content-type", "application/json"],
    messageType === "exception" ? [":exception-type", type] : [":event-type", type],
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
const textFrame = (content: string) => frame("assistantResponseEvent", { content });
const thinkingFrame = (text: string) => frame("reasoningContentEvent", { text });
// A finished Kiro answer ends with these three frames.
const closingFrames = () => [
  frame("metadataEvent", { stopReason: "END_TURN" }),
  frame("contextUsageEvent", { contextUsagePercentage: 1 }),
  frame("meteringEvent", { unit: "credit", usage: 0.1 }),
];
const exceptionFrame = (type: string, message: string, reason?: string) =>
  frame(type, reason ? { message, reason } : { message }, "exception");
const REFUSAL_EXPLANATION =
  "The selected model cannot continue this conversation. Please select a different model.";
const refusalFrames = (category: string) => [
  frame("metadataEvent", {
    stopReason: "CONTENT_FILTERED",
    stopDetails: { refusal: { category, explanation: REFUSAL_EXPLANATION } },
  }),
  frame("contextUsageEvent", { contextUsagePercentage: 4.9 }),
];

// ---- a canned Kiro in place of fetch ------------------------------------------------------------
type Piece = { bytes: Uint8Array; waitMs?: number };
type Canned =
  { status: number; json: unknown; headers?: Record<string, string> } | { pieces: Piece[] };
type BodyState = { cancelled: boolean; aborted: boolean };
type Sent = { body: Json; modelId: string; signal: AbortSignal | null; state: BodyState | null };
const stream = (...frames: Uint8Array[]): Canned => ({
  pieces: frames.map((bytes) => ({ bytes })),
});

// An event-stream body that can pause before a piece. Like a real fetch body, it fails with an
// AbortError when the request's signal aborts, and it records a cancel from the reader.
function kiroBody(pieces: Piece[], state: BodyState, signal: AbortSignal | null) {
  let next = 0;
  let wake: (() => void) | null = null;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      signal?.addEventListener(
        "abort",
        () => {
          state.aborted = true;
          wake?.();
          try {
            controller.error(new DOMException("This operation was aborted", "AbortError"));
          } catch {
            // already closed or cancelled
          }
        },
        { once: true }
      );
    },
    async pull(controller) {
      const piece = pieces[next++];
      if (!piece) {
        controller.close();
        return;
      }
      if (piece.waitMs) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, piece.waitMs);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
      if (state.aborted || state.cancelled) return;
      controller.enqueue(piece.bytes);
    },
    cancel() {
      state.cancelled = true;
      wake?.();
    },
  });
}

// Answers each request with the next canned answer and records what was sent.
function cannedKiro(answers: Canned[], sent: Sent[]): typeof fetch {
  let index = 0;
  return (async (_url: unknown, init: { body?: string; signal?: AbortSignal | null } = {}) => {
    const signal = init.signal ?? null;
    if (signal?.aborted) throw new DOMException("This operation was aborted", "AbortError");
    const body = JSON.parse(String(init.body || "{}"));
    const record: Sent = {
      body,
      modelId: body?.conversationState?.currentMessage?.userInputMessage?.modelId || "",
      signal,
      state: null,
    };
    sent.push(record);
    const answer = answers[Math.min(index++, answers.length - 1)];
    if ("json" in answer) {
      return new Response(JSON.stringify(answer.json), {
        status: answer.status,
        headers: { "content-type": "application/json", ...answer.headers },
      });
    }
    record.state = { cancelled: false, aborted: false };
    return new Response(kiroBody(answer.pieces, record.state, signal), {
      status: 200,
      headers: { "content-type": "application/vnd.amazon.eventstream" },
    });
  }) as unknown as typeof fetch;
}

// Runs `fn` with fetch answering from `answers`; fetch is put back afterwards, whatever happens.
const realFetch = globalThis.fetch;
async function withKiro<T>(answers: Canned[], fn: (sent: Sent[]) => Promise<T>): Promise<T> {
  const sent: Sent[] = [];
  globalThis.fetch = cannedKiro(answers, sent);
  try {
    return await fn(sent);
  } finally {
    globalThis.fetch = realFetch;
  }
}

function setEnv(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
// Runs `fn` with one environment variable set (or unset) and puts the old value back after.
async function withEnv<T>(name: string, value: string | undefined, fn: () => T | Promise<T>) {
  const saved = process.env[name];
  setEnv(name, value);
  try {
    return await fn();
  } finally {
    setEnv(name, saved);
  }
}

// ---- the request on both paths ------------------------------------------------------------------
await initTranslators();
const claudeRequest = (model: string) => ({
  model,
  max_tokens: 4096,
  stream: true,
  system: [{ type: "text", text: "You are a coding assistant." }],
  tools: [
    {
      name: "Bash",
      description: "Run a shell command",
      input_schema: { type: "object", properties: { command: { type: "string" } } },
    },
  ],
  messages: [{ role: "user", content: "Why does the build fail?" }],
});
const kiroRequest = (model: string, switchValue: string | undefined) =>
  withEnv(
    "TROUTEAI_KIRO_CLAUDE_DIRECT",
    switchValue,
    () =>
      translateRequest(
        "claude",
        "kiro",
        model,
        claudeRequest(model),
        true,
        CREDENTIALS,
        "kiro"
      ) as Json
  );

type Path = { name: string; body: Json; clientResponseFormat?: string };
async function pathsFor(model: string) {
  const marked = await kiroRequest(model, undefined);
  const plain = await kiroRequest(model, "0");
  return {
    // A Claude client on the direct path.
    direct: { name: "direct", body: marked, clientResponseFormat: "claude" } as Path,
    // The old path: the switch off for a Claude client, or any OpenAI client.
    oldClaude: { name: "old, Claude client", body: plain, clientResponseFormat: "claude" } as Path,
    oldOpenAI: { name: "old, OpenAI client", body: plain, clientResponseFormat: "openai" } as Path,
    // A marked request without a Claude client to read Anthropic events.
    markedOpenAI: { name: "marked, OpenAI client", body: marked, clientResponseFormat: "openai" },
    markedNone: { name: "marked, no client format", body: marked } as Path,
  };
}
const P = await pathsFor(MODEL);

function execute(
  path: Path,
  opts: { model?: string; signal?: AbortSignal; stream?: boolean } = {}
) {
  return new KiroExecutor().execute({
    model: opts.model || MODEL,
    body: structuredClone(path.body),
    stream: opts.stream ?? true,
    credentials: CREDENTIALS,
    signal: opts.signal,
    log: QUIET_LOG,
    clientResponseFormat: path.clientResponseFormat,
  } as never) as Promise<{ response: Response }>;
}

// What the Claude client reads: the executor's stream through the stream pipeline's translation.
const claudeStream = (response: Response, path: Path, model = MODEL) =>
  (response.body as ReadableStream<Uint8Array>).pipeThrough(
    createSSEStream({
      targetFormat: "kiro",
      sourceFormat: "claude",
      provider: "kiro",
      model,
      body: path.body,
    }) as never
  ) as ReadableStream<Uint8Array>;

// Reads a stream to its end, chunk by chunk; an error ends it (what came before is kept).
async function readAll(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let error: unknown = null;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(decoder.decode(value, { stream: true }));
    }
  } catch (e) {
    error = e;
  }
  return { text: chunks.join(""), chunks, error };
}

type Ev = { event: string; data: Json };
// SSE events (comment lines skipped); data that is not JSON is kept as { raw }.
function sseEvents(text: string): Ev[] {
  const events: Ev[] = [];
  for (const block of text.split("\n\n")) {
    let event = "";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).trim());
    }
    if (!event && data.length === 0) continue;
    events.push({ event, data: parseJson(data.join("\n")) ?? { raw: data.join("\n") } });
  }
  return events;
}
const deltas = (events: Ev[], type: string, field: string) =>
  events
    .filter((e) => e.data.type === "content_block_delta" && e.data.delta?.type === type)
    .map((e) => e.data.delta[field])
    .join("");
const textOf = (events: Ev[]) => deltas(events, "text_delta", "text");
const thinkingOf = (events: Ev[]) => deltas(events, "thinking_delta", "thinking");
const stopOf = (events: Ev[]) =>
  events.find((e) => e.data.type === "message_delta")?.data.delta ?? null;
const kinds = (events: Ev[]) =>
  events.map((e) =>
    e.data.type === "content_block_delta"
      ? `delta:${e.data.delta?.type}`
      : e.data.type === "content_block_start"
        ? `start:${e.data.content_block?.type}`
        : String(e.data.type ?? e.event)
  );
// The executor's own output: Anthropic events (each named as its data says, message_start first)
// or OpenAI chunks (data lines only, chat.completion.chunk objects, then [DONE]).
function answerFormatOf(text: string): string {
  const events = sseEvents(text);
  if (
    events[0]?.event === "message_start" &&
    events.every((e) => e.event !== "" && e.event === e.data.type)
  ) {
    return "anthropic";
  }
  if (
    events.length > 1 &&
    !/^event:/m.test(text) &&
    events.slice(0, -1).every((e) => e.data.object === "chat.completion.chunk") &&
    events[events.length - 1].data.raw === "[DONE]"
  ) {
    return "openai";
  }
  return "other";
}

// ---- 1. Kiro errors before any content ----------------------------------------------------------
// Before anything reached the client the executor answers with Kiro's HTTP error, so chatCore can
// ask again, move to another account or to the next combo step. chatCore decides on the Response
// alone (the rest of the executor's result is the request it sent, kept for the logs): its
// status, its body (message, code and type: parseUpstreamError) and retry-after. From those come
// the account's state
// (classifyProviderError), the "high load" rule that moves on without a cooldown
// (isHighLoadAnswer) and the next-account / cooldown decision (checkFallbackError, as
// markAccountUnavailable calls it). All of it is compared with the old path.
async function errorSignals(response: Response, model = MODEL) {
  const parsed = await parseUpstreamError(response.clone(), "kiro");
  const errorText = formatProviderError(
    new Error(parsed.message),
    "kiro",
    model,
    parsed.statusCode
  );
  const retrySec = parsed.retryAfterMs ? Math.ceil(parsed.retryAfterMs / 1000) : 0;
  const decision = checkFallbackError(
    parsed.statusCode,
    errorText,
    0,
    model,
    "kiro",
    retrySec > 0 ? { "retry-after": String(retrySec) } : null
  );
  return {
    status: response.status,
    contentType: response.headers.get("content-type"),
    retryAfter: response.headers.get("retry-after"),
    body: await response.clone().text(),
    message: parsed.message,
    code: parsed.errorCode ?? null,
    type: parsed.errorType ?? null,
    retryAfterMs: parsed.retryAfterMs,
    accountState: classifyProviderError(parsed.statusCode, parsed.message, "kiro"),
    highLoad: isHighLoadAnswer(parsed.statusCode, errorText),
    nextAccount: decision.shouldFallback,
    reason: decision.reason ?? null,
    cooldownSec: Math.round((decision.cooldownMs || 0) / 1000),
  };
}
await part("1. errors before content", async () => {
  const aws = (name: string) => `com.amazon.aws.codewhisperer#${name}`;
  const kiroErrors: Array<{
    label: string;
    answer: Canned;
    status: number;
    retryAfter: string | null;
  }> = [
    {
      label: "400 ValidationException",
      answer: {
        status: 400,
        json: {
          __type: aws("ValidationException"),
          message: "Improperly formed request.",
          reason: null,
        },
      },
      status: 400,
      retryAfter: null,
    },
    {
      label: "401",
      answer: {
        status: 401,
        json: { __type: aws("UnauthorizedException"), message: "The bearer token is not valid." },
      },
      status: 401,
      retryAfter: null,
    },
    {
      label: "403 AccessDeniedException",
      answer: {
        status: 403,
        json: {
          __type: aws("AccessDeniedException"),
          message: "User is not authorized to make this call.",
          reason: null,
        },
      },
      status: 403,
      retryAfter: null,
    },
    {
      label: "429 ThrottlingException with retry-after",
      answer: {
        status: 429,
        headers: { "retry-after": "7" },
        json: { __type: aws("ThrottlingException"), message: "Rate exceeded.", reason: null },
      },
      status: 429,
      retryAfter: "7",
    },
    {
      label: "500 InternalServerException",
      answer: {
        status: 500,
        json: {
          __type: aws("InternalServerException"),
          message: "Encountered an unexpected error when processing the request, please try again.",
        },
      },
      status: 500,
      retryAfter: null,
    },
    {
      label: "503 'unexpectedly high load'",
      answer: {
        status: 503,
        headers: { "retry-after": "3" },
        json: {
          __type: aws("ServiceUnavailableException"),
          message:
            "Encountered unexpectedly high load when processing the request, please try again.",
        },
      },
      status: 503,
      retryAfter: "3",
    },
    {
      // kiroCapacityErrorAsOverload: a model without room is an overload (529), not a rate limit
      // of the account. Its answer is rebuilt without Kiro's headers, on both paths.
      label: "429 INSUFFICIENT_MODEL_CAPACITY (the capacity answer, a 529 overload)",
      answer: {
        status: 429,
        headers: { "retry-after": "5" },
        json: {
          __type: aws("ThrottlingException"),
          message: "I am experiencing high traffic, please try again shortly.",
          reason: "INSUFFICIENT_MODEL_CAPACITY",
        },
      },
      status: 529,
      retryAfter: null,
    },
    {
      // An exception as the first frame of an HTTP 200 answer: nothing reached the client yet.
      label: "200 whose first frame is a ThrottlingException",
      answer: stream(exceptionFrame("ThrottlingException", "Rate exceeded.")),
      status: 429,
      retryAfter: null,
    },
    {
      label: "200 with no frame at all",
      answer: { pieces: [] },
      status: 502,
      retryAfter: null,
    },
  ];
  const errorBodies = new Map<number, string>();
  for (const e of kiroErrors) {
    const results: Array<{ signals: Awaited<ReturnType<typeof errorSignals>>; requests: number }> =
      [];
    for (const path of [P.direct, P.oldOpenAI, P.oldClaude]) {
      results.push(
        await withKiro([e.answer], async (sent) => {
          const { response } = await execute(path);
          return { signals: await errorSignals(response), requests: sent.length };
        })
      );
    }
    const [direct, oldOpenAI, oldClaude] = results;
    const d = direct.signals;
    // Kiro's own HTTP error per status (the first case of each), for the error types below.
    if (!errorBodies.has(d.status)) errorBodies.set(d.status, d.body);
    check(
      `1. before content, Kiro ${e.label}: the Claude client gets an HTTP ${e.status} error, not a 200 stream, with the old path's status, retry-after, body and retry / next-account signals`,
      d.status === e.status &&
        !String(d.contentType).includes("text/event-stream") &&
        d.retryAfter === e.retryAfter &&
        same(d, oldOpenAI.signals) &&
        same(d, oldClaude.signals) &&
        results.every((r) => r.requests === 1),
      JSON.stringify({
        direct: d,
        old: oldOpenAI.signals,
        requests: results.map((r) => r.requests),
      })
    );
  }
  // The type of the Messages API error each status becomes for a Claude client (the
  // /v1/messages route shapes errors with these two).
  const wanted: Array<[number, string]> = [
    [400, "invalid_request_error"],
    [401, "authentication_error"],
    [403, "permission_error"],
    [429, "rate_limit_error"],
    [500, "api_error"],
    [503, "overloaded_error"],
    [529, "overloaded_error"],
  ];
  for (const [status, type] of wanted) {
    const body = parseJson(errorBodies.get(status) || "") || {};
    const shaped = toAnthropicErrorBody(status, body);
    check(
      `1. Kiro ${status} before content -> Messages API error type ${type} (anthropicErrorTypeForStatus, and toAnthropicErrorBody of the executor's error)`,
      anthropicErrorTypeForStatus(status) === type &&
        shaped?.status === status &&
        shaped.body.type === "error" &&
        (shaped.body.error as Json)?.type === type &&
        (shaped.body.error as Json)?.message === body.message,
      `${anthropicErrorTypeForStatus(status)} ${JSON.stringify(shaped)}`
    );
  }
});

// ---- 2. A prompt Kiro finds too long ------------------------------------------------------------
// Claude Code compacts the conversation by itself when an error says "prompt is too long: N tokens
// > M maximum"; Kiro says "Input is too long." with no numbers.
await part("2. too-long prompt", async () => {
  const PROMPT_TOO_LONG = /^prompt is too long: (\d+) tokens > (\d+) maximum$/;
  const tooLong: Canned = {
    status: 400,
    json: { message: "Input is too long.", reason: "CONTENT_LENGTH_EXCEEDS_THRESHOLD" },
  };
  const errorOf = (path: Path, answer: Canned) =>
    withKiro([answer], async () => {
      const { response } = await execute(path);
      return { response, status: response.status, text: await response.clone().text() };
    });
  const contextWindow = getModelContextLimit("kiro", MODEL);
  const claude = await errorOf(P.direct, tooLong);
  const body = parseJson(claude.text);
  const numbers = PROMPT_TOO_LONG.exec(String(body?.error?.message));
  check(
    "2. too-long prompt (Kiro 400 CONTENT_LENGTH_EXCEEDS_THRESHOLD), Claude client: 400 invalid_request_error 'prompt is too long: N tokens > M maximum', N > M, M the model's window",
    claude.status === 400 &&
      body?.type === "error" &&
      body.error?.type === "invalid_request_error" &&
      !!numbers &&
      Number(numbers[1]) > Number(numbers[2]) &&
      Number(numbers[2]) === contextWindow,
    `${claude.status} ${claude.text}, window ${contextWindow}`
  );
  // Claude Code drops as much as the gap N - M says, also from its own summary request: a gap of
  // one token (N = M + 1) made it send that request again and again, one round less each time.
  check(
    "2. too-long prompt whose estimate is under the window: N is 5 % over the window M (never M + 1), so Claude Code drops enough at once",
    !!numbers && Number(numbers[1]) === Math.ceil(contextWindow * 1.05),
    `${numbers?.[1]} > ${numbers?.[2]}`
  );
  // chatCore relays a Claude client's 4xx body as it came (createErrorResult with passthrough);
  // handleChat then rewords overflow errors it does not find in Anthropic's words
  // (normalizeContextOverflowResponse) and the route shapes the error (withAnthropicErrorShape).
  const parsed = await parseUpstreamError(claude.response.clone(), "kiro");
  const result = createErrorResult(
    parsed.statusCode,
    formatProviderError(new Error(parsed.message), "kiro", MODEL, parsed.statusCode),
    parsed.retryAfterMs,
    parsed.errorCode as string | undefined,
    parsed.errorType as string | undefined,
    parsed.responseBody,
    { passthrough: true, upstreamHeaders: claude.response.headers }
  );
  const routed = await withAnthropicErrorShape(
    await normalizeContextOverflowResponse(result.response, "claude")
  );
  const routedBody = parseJson(await routed.text());
  check(
    "2. too-long prompt: the same words reach Claude Code through chatCore's error result and the /v1/messages route",
    routed.status === 400 &&
      routedBody?.type === "error" &&
      routedBody.error?.type === "invalid_request_error" &&
      routedBody.error?.message === body?.error?.message,
    JSON.stringify(routedBody)
  );
  const others = [];
  for (const path of [P.oldOpenAI, P.markedOpenAI, P.markedNone]) {
    others.push(await errorOf(path, tooLong));
  }
  check(
    "2. too-long prompt, OpenAI client: Kiro's own 400 body, byte for byte as on the old path (also for a marked request read by an OpenAI client or none)",
    others.every((o) => o.status === 400 && o.text === JSON.stringify(tooLong.json)),
    others.map((o) => `${o.status} ${o.text}`).join(" | ")
  );
  const inStream = stream(exceptionFrame("ValidationException", "Input is too long."));
  const claudeExc = await errorOf(P.direct, inStream);
  const oldExc = await errorOf(P.oldOpenAI, inStream);
  const excNumbers = PROMPT_TOO_LONG.exec(String(parseJson(claudeExc.text)?.error?.message));
  check(
    "2. the same words in an EventStream exception before any content: the same 400 'prompt is too long' for a Claude client, the old path's 400 for an OpenAI client",
    claudeExc.status === 400 &&
      !!excNumbers &&
      Number(excNumbers[1]) > Number(excNumbers[2]) &&
      oldExc.status === 400 &&
      parseJson(oldExc.text)?.message === "Input is too long.",
    `${claudeExc.status} ${claudeExc.text} | ${oldExc.status} ${oldExc.text}`
  );
});

// ---- 3. Errors after content --------------------------------------------------------------------
// Once text went out the status line is spent: the answer has to end as an error the client
// retries (the Anthropic SDK throws on `event: error`), never as a finished message.
await part("3. errors after content", async () => {
  type Failure = ReturnType<typeof failureOf>;
  function failureOf(events: Ev[]) {
    const at = events.findIndex((e) => e.event === "error");
    const error = at >= 0 ? events[at].data : null;
    return {
      kinds: kinds(events).join(","),
      startedWith: events[0]?.event ?? null,
      text: textOf(events.slice(0, Math.max(at, 0))),
      errorType: error?.error?.type ?? null,
      errorMessage: error?.error?.message ?? null,
      // Anthropic's error event carries {type, error: {type, message}} and nothing else.
      errorFields: error
        ? `${Object.keys(error).sort().join(",")}/${Object.keys(error.error || {})
            .sort()
            .join(",")}`
        : null,
      stopReason: events.some((e) => e.data.type === "message_delta" && e.data.delta?.stop_reason),
      after: at >= 0 ? events.slice(at + 1).map((e) => e.event) : null,
      named: events.every((e) => e.event === e.data.type),
    };
  }
  const endsAsError = (f: Failure, text: string) =>
    f.startedWith === "message_start" &&
    f.text === text &&
    ANTHROPIC_ERROR_TYPES.has(f.errorType) &&
    f.errorFields === "error,type/message,type" &&
    !f.stopReason &&
    // Nothing after the error event: the Messages API ends a failed stream with it.
    !!f.after &&
    f.after.length === 0 &&
    f.named;
  const clientFailure = (path: Path, answer: Canned) =>
    withKiro([answer], async () => {
      const { response } = await execute(path);
      return failureOf(sseEvents((await readAll(claudeStream(response, path))).text));
    });

  const SERVER_ERROR =
    "Encountered an unexpected error when processing the request, please try again.";
  const afterText = (exception: Uint8Array) =>
    stream(textFrame("Hello "), textFrame("world"), exception);
  const direct = await clientFailure(
    P.direct,
    afterText(exceptionFrame("InternalServerException", SERVER_ERROR))
  );
  const old = await clientFailure(
    P.oldClaude,
    afterText(exceptionFrame("InternalServerException", SERVER_ERROR))
  );
  check(
    "3. EventStream exception after text: the Claude client gets the text, then event: error (api_error, Kiro's message), no message_delta stop_reason, nothing after it; as on the old path",
    endsAsError(direct, "Hello world") &&
      direct.errorType === "api_error" &&
      direct.errorMessage === SERVER_ERROR &&
      same(direct, old),
    JSON.stringify({ direct, old })
  );

  const byType: Array<[string, string, string | undefined, string]> = [
    ["ThrottlingException", "Rate exceeded.", undefined, "rate_limit_error"],
    [
      "ThrottlingException",
      "I am experiencing high traffic, please try again shortly.",
      "INSUFFICIENT_MODEL_CAPACITY",
      "overloaded_error",
    ],
    ["ValidationException", "Improperly formed request.", undefined, "invalid_request_error"],
    ["AccessDeniedException", "User is not authorized.", undefined, "permission_error"],
    ["ServiceUnavailableException", "Try again later.", undefined, "api_error"],
  ];
  const seen: string[] = [];
  let allTyped = true;
  for (const [type, message, reason, want] of byType) {
    const d = await clientFailure(P.direct, afterText(exceptionFrame(type, message, reason)));
    const o = await clientFailure(P.oldClaude, afterText(exceptionFrame(type, message, reason)));
    seen.push(`${type}${reason ? `/${reason}` : ""}: ${d.errorType} (old ${o.errorType})`);
    if (!endsAsError(d, "Hello world") || d.errorType !== want || !same(d, o)) allTyped = false;
  }
  check(
    "3. exception after text, by Kiro's exception type: rate_limit_error, overloaded_error (capacity), invalid_request_error, permission_error, api_error; as on the old path",
    allTyped,
    seen.join("; ")
  );

  // Claude Code's answers are mostly thinking and tool calls: the error can come while one of
  // those blocks is still open.
  const openBlocks: Array<[string, Canned, string, string]> = [
    [
      "thinking",
      stream(
        thinkingFrame("Reading the build log first."),
        exceptionFrame("InternalServerException", SERVER_ERROR)
      ),
      "",
      "start:thinking",
    ],
    [
      "tool call",
      stream(
        textFrame("Let me look."),
        frame("toolUseEvent", { toolUseId: "tooluse_fake1", name: "Bash", input: '{"comm' }),
        exceptionFrame("InternalServerException", SERVER_ERROR)
      ),
      "Let me look.",
      "start:tool_use",
    ],
  ];
  const openSeen: Json[] = [];
  let openOk = true;
  for (const [label, answer, text, block] of openBlocks) {
    const d = await clientFailure(P.direct, answer);
    const o = await clientFailure(P.oldClaude, answer);
    openSeen.push({ label, direct: d, old: o });
    if (
      !endsAsError(d, text) ||
      d.errorType !== "api_error" ||
      !d.kinds.includes(block) ||
      d.kinds.indexOf(block) > d.kinds.indexOf("error") ||
      // A failure while only thinking was shown is asked once more in the same message (the
      // canned Kiro fails again): the first thinking block is closed unsigned and the second
      // attempt's thinking and its error follow.
      (label === "thinking" &&
        d.kinds !==
          "message_start,start:thinking,delta:thinking_delta,content_block_stop,start:thinking,delta:thinking_delta,error") ||
      !same(d, o)
    ) {
      openOk = false;
    }
  }
  check(
    "3. exception while a thinking block or a tool call is open: the block, then event: error, no stop_reason (no tool_use stop either), nothing after it; after only thinking it first asks once more in the same message; as on the old path",
    openOk,
    JSON.stringify(openSeen)
  );

  const cutDirect = await clientFailure(P.direct, stream(textFrame("Hello "), textFrame("world")));
  const cutOld = await clientFailure(P.oldClaude, stream(textFrame("Hello "), textFrame("world")));
  check(
    "3. answer cut off (no stop reason, none of Kiro's closing frames): text, then event: error api_error asking for a retry, no stop_reason, nothing after it; as on the old path",
    endsAsError(cutDirect, "Hello world") &&
      cutDirect.errorType === "api_error" &&
      cutDirect.errorMessage === "Kiro ended the answer before it was complete. Please retry." &&
      same(cutDirect, cutOld),
    JSON.stringify({ direct: cutDirect, old: cutOld })
  );

  // A non-streaming client: chatCore reads the executor's whole answer and reports a Kiro answer
  // with an error event as an error (nonStreamingResponseParse.ts) before building a Message.
  const nonStream = (path: Path, answer: Canned) =>
    withKiro([answer], async () => {
      const { response } = await execute(path, { stream: false });
      const sse = await response.text();
      return { error: extractSSEErrorMessage(sse), message: assembleKiroClaudeMessage(sse) };
    });
  const failures = [
    afterText(exceptionFrame("InternalServerException", SERVER_ERROR)),
    stream(textFrame("Hello "), textFrame("world")),
  ];
  const nonStreamResults = [];
  for (const answer of failures) {
    nonStreamResults.push({
      direct: await nonStream(P.direct, answer),
      old: await nonStream(P.oldClaude, answer),
    });
  }
  check(
    "3. non-streaming client: both failures stay errors (the error is found, no Message is built from a failed answer), as on the old path",
    nonStreamResults.every(
      (r) => !!r.direct.error && r.direct.error === r.old.error && r.direct.message === null
    ),
    JSON.stringify(nonStreamResults)
  );
});

// ---- 4. Refusals --------------------------------------------------------------------------------
// Kiro's model can refuse a request before writing anything (CONTENT_FILTERED). The fallback
// model is not set by an environment variable or an argument: it is the executor's fixed table
// keyed by Kiro's model id (kiroRefusalFallbackModel), and TROUTEAI_KIRO_REFUSAL_FALLBACK=0
// switches it off.
await part("4. refusals", async () => {
  const OPUS = "claude-opus-5.5";
  const off = await withEnv("TROUTEAI_KIRO_REFUSAL_FALLBACK", "0", () =>
    kiroRefusalFallbackModel(OPUS)
  );
  check(
    "4. the refusal fallback comes from the executor's table: claude-opus-5.5 -> claude-opus-4.8, none for claude-sonnet-5; TROUTEAI_KIRO_REFUSAL_FALLBACK=0 turns it off",
    kiroRefusalFallbackModel(OPUS) === "claude-opus-4.8" &&
      kiroRefusalFallbackModel(MODEL) === "" &&
      off === "",
    `${kiroRefusalFallbackModel(OPUS)} / ${kiroRefusalFallbackModel(MODEL)} / ${off}`
  );
  const opus = await pathsFor(OPUS);
  const fallbackRun = (path: Path) =>
    withKiro(
      [
        stream(...refusalFrames("CYBER")),
        stream(textFrame("Here is the fix."), ...closingFrames()),
      ],
      async (sent) => {
        const { response } = await execute(path, { model: OPUS });
        const events = sseEvents((await readAll(claudeStream(response, path, OPUS))).text);
        return {
          asked: sent.map((s) => s.modelId).join(" > "),
          header: response.headers.get("x-trouteai-answering-model"),
          model: events[0]?.data.message?.model ?? null,
          text: textOf(events),
          stop: stopOf(events)?.stop_reason ?? null,
          error: events.some((e) => e.event === "error"),
        };
      }
    );
  const fbDirect = await fallbackRun(opus.direct);
  const fbOld = await fallbackRun(opus.oldClaude);
  check(
    "4. refusal with a fallback model: the fallback's answer reaches the Claude client (its text, end_turn, model claude-opus-4.8 in message_start and x-trouteai-answering-model); as on the old path",
    fbDirect.asked === "claude-opus-5.5 > claude-opus-4.8" &&
      fbDirect.text === "Here is the fix." &&
      fbDirect.stop === "end_turn" &&
      fbDirect.model === "claude-opus-4.8" &&
      fbDirect.header === "claude-opus-4.8" &&
      !fbDirect.error &&
      same(fbDirect, fbOld),
    JSON.stringify({ direct: fbDirect, old: fbOld })
  );

  const wantDetails = { type: "refusal", category: "cyber", explanation: REFUSAL_EXPLANATION };
  // No fallback answer: a model with none in the table and Opus 5.5 with the fallback off (the
  // answer writer ends Kiro's own answer with the refusal), and Opus 5.5 whose fallback cannot be
  // asked (the executor writes a refusal answer of its own, kiroRefusalSseResponse).
  const noFallback: Array<{
    label: string;
    model: string;
    paths: Path[];
    fallbackSwitch?: string;
    answers: () => Canned[];
    requests: number;
  }> = [
    {
      label: "no fallback in the table",
      model: MODEL,
      paths: [P.direct, P.oldClaude],
      answers: () => [stream(...refusalFrames("CYBER"))],
      requests: 1,
    },
    {
      label: "fallback switched off",
      model: OPUS,
      paths: [opus.direct, opus.oldClaude],
      fallbackSwitch: "0",
      answers: () => [stream(...refusalFrames("CYBER"))],
      requests: 1,
    },
    {
      label: "fallback cannot be asked (402)",
      model: OPUS,
      paths: [opus.direct, opus.oldClaude],
      answers: () => [
        stream(...refusalFrames("CYBER")),
        { status: 402, json: { message: "You have reached the limit.", reason: "MONTHLY_LIMIT" } },
      ],
      requests: 2,
    },
  ];
  const streamed: Json[] = [];
  const buffered: Json[] = [];
  for (const c of noFallback) {
    for (const path of c.paths) {
      await withEnv("TROUTEAI_KIRO_REFUSAL_FALLBACK", c.fallbackSwitch, async () => {
        streamed.push(
          await withKiro(c.answers(), async (sent) => {
            const { response } = await execute(path, { model: c.model });
            const events = sseEvents((await readAll(claudeStream(response, path, c.model))).text);
            return {
              case: `${c.label}, ${path.name}`,
              direct: path.clientResponseFormat === "claude" && !!path.body._answerFormat,
              kinds: kinds(events).join(","),
              model: events[0]?.data.message?.model ?? null,
              stop: stopOf(events),
              error: events.some((e) => e.event === "error"),
              requests: sent.length,
              wantRequests: c.requests,
              wantModel: c.model,
            };
          })
        );
        buffered.push(
          await withKiro(c.answers(), async () => {
            const { response } = await execute(path, { model: c.model, stream: false });
            const parsed = parseNonStreamingSSEPayload(await response.text(), "kiro", c.model);
            // chatCore translates a body that is not already in the client's format.
            const message = (
              parsed && parsed.format !== "claude"
                ? translateNonStreamingResponse(parsed.body, parsed.format, "claude")
                : parsed?.body
            ) as Json | undefined;
            return {
              case: `${c.label}, ${path.name}`,
              direct: path.clientResponseFormat === "claude" && !!path.body._answerFormat,
              format: parsed?.format ?? null,
              type: message?.type ?? null,
              stop: message?.stop_reason ?? null,
              details: message?.stop_details ?? null,
              content: message?.content ?? null,
            };
          })
        );
      });
    }
  }
  check(
    "4. refusal without a fallback answer (none in the table, switched off, or not reachable), streaming: message_start, message_delta stop_reason refusal with stop_details (type, category, explanation), message_stop; no error; the old path stops the same way",
    streamed.length === 6 &&
      streamed.every(
        (s) =>
          (!s.direct || s.kinds === "message_start,message_delta,message_stop") &&
          s.model === s.wantModel &&
          s.stop?.stop_reason === "refusal" &&
          same(s.stop?.stop_details, wantDetails) &&
          !s.error &&
          s.requests === s.wantRequests
      ),
    JSON.stringify(streamed)
  );
  check(
    "4. refusal without a fallback answer, non-streaming: parseNonStreamingSSEPayload builds the Claude Message (stop_reason refusal, stop_details, no content); the old path's Message stops the same way",
    buffered.length === 6 &&
      buffered.every(
        (m) =>
          (!m.direct ||
            (m.format === "claude" && Array.isArray(m.content) && m.content.length === 0)) &&
          m.type === "message" &&
          m.stop === "refusal" &&
          same(m.details, wantDetails)
      ),
    JSON.stringify(buffered)
  );
});

// ---- 5. The client goes away (Esc in Claude Code) -----------------------------------------------
// chatCore runs execute() through executeWithUpstreamStartTimeout with the stream controller's
// signal, which aborts when the client's request does (createStreamController), and pipes the
// answer through pipeWithDisconnect. Kiro is still writing in every case (a long pause in its
// answer), so only the abort can end it early.
await part("5. client goes away", async () => {
  const LONG_PAUSE = 10_000;
  // How a promise settled within `ms`: "resolved", the error's name, or "pending".
  const settledWithin = (promise: Promise<unknown>, ms: number) =>
    Promise.race([
      promise.then(
        () => "resolved",
        (e) => String((e as Error)?.name || "rejected")
      ),
      sleep(ms).then(() => "pending"),
    ]);
  const chatCoreRun = (path: Path, client: AbortController) => {
    const streamController = createStreamController({
      clientAbortSignal: client.signal,
      clientResponseFormat: path.clientResponseFormat,
    } as never);
    const executor = new KiroExecutor();
    const pending = executeWithUpstreamStartTimeout({
      executor,
      provider: "kiro",
      model: MODEL,
      signal: streamController.signal,
      log: QUIET_LOG,
      execute: (signal) =>
        executor.execute({
          model: MODEL,
          body: structuredClone(path.body),
          stream: true,
          credentials: CREDENTIALS,
          signal,
          log: QUIET_LOG,
          clientResponseFormat: path.clientResponseFormat,
        } as never) as Promise<{ response: Response }>,
    });
    return { streamController, pending };
  };
  const stopped = (s: Sent | undefined) =>
    !!s?.signal?.aborted && !!(s.state?.aborted || s.state?.cancelled);
  const readUntil = async (reader: ReadableStreamDefaultReader<Uint8Array>, needle: string) => {
    const decoder = new TextDecoder();
    let seen = "";
    while (!seen.includes(needle)) {
      const { done, value } = await reader.read();
      if (done) break;
      seen += decoder.decode(value, { stream: true });
    }
    return seen.includes(needle);
  };
  const helloThenPause = (): Canned[] => [
    {
      pieces: [
        { bytes: textFrame("Hello") },
        { bytes: textFrame(" never sent"), waitMs: LONG_PAUSE },
      ],
    },
  ];

  // a. Kiro is still thinking: its thinking reaches the client as it comes (execute() returned at
  // Kiro's first frame).
  const whileThinking = [];
  for (const path of [P.direct, P.oldClaude]) {
    {
      whileThinking.push(
        await withKiro(
          [
            {
              pieces: [
                { bytes: thinkingFrame("Reading the build log first.") },
                { bytes: textFrame("Never sent."), waitMs: LONG_PAUSE },
              ],
            },
          ],
          async (sent) => {
            const client = new AbortController();
            const { streamController, pending } = chatCoreRun(path, client);
            const before = await settledWithin(pending, 1000);
            const { response } = await pending;
            const out = pipeWithDisconnect(
              response,
              createSSEStream({
                targetFormat: "kiro",
                sourceFormat: "claude",
                provider: "kiro",
                model: MODEL,
                body: path.body,
              }) as never,
              streamController as never
            ) as ReadableStream<Uint8Array>;
            const reader = out.getReader();
            const sawThinking = await readUntil(reader, "Reading the build log first.");
            client.abort();
            const after = await settledWithin(
              (async () => {
                for (;;) if ((await reader.read()).done) return;
              })(),
              1000
            );
            return {
              path: path.name,
              before,
              sawThinking,
              after,
              stopped: stopped(sent[0]),
              requests: sent.length,
            };
          }
        )
      );
    }
  }
  check(
    "5. Esc while Kiro is still thinking: the client has read the thinking (execute() returned at Kiro's first frame), the Kiro request's signal aborts, its body stops and the client's stream ends at once; as on the old path",
    whileThinking.every(
      (r) =>
        r.before === "resolved" &&
        r.sawThinking === true &&
        r.after === "resolved" &&
        r.stopped &&
        r.requests === 1
    ),
    JSON.stringify(whileThinking)
  );

  // b. Text has reached the client when the client's request aborts.
  const midAnswer = [];
  for (const path of [P.direct, P.oldClaude]) {
    midAnswer.push(
      await withKiro(helloThenPause(), async (sent) => {
        const client = new AbortController();
        const { streamController, pending } = chatCoreRun(path, client);
        const { response } = await pending;
        const out = pipeWithDisconnect(
          response,
          createSSEStream({
            targetFormat: "kiro",
            sourceFormat: "claude",
            provider: "kiro",
            model: MODEL,
            body: path.body,
          }) as never,
          streamController as never
        ) as ReadableStream<Uint8Array>;
        const reader = out.getReader();
        const sawText = await readUntil(reader, '"text":"Hello"');
        client.abort();
        const end = await settledWithin(
          (async () => {
            for (;;) if ((await reader.read()).done) return;
          })(),
          1000
        );
        return { path: path.name, sawText, end, stopped: stopped(sent[0]) };
      })
    );
  }
  check(
    "5. Esc mid-answer: the Kiro request's signal aborts, its body stops and the client's stream ends at once; as on the old path",
    midAnswer.every((r) => r.sawText && r.end !== "pending" && r.stopped),
    JSON.stringify(midAnswer)
  );

  // c. The client's stream is closed (its reader cancelled), with no signal at all: the cancel
  // alone travels back through createSSEStream and the executor to Kiro's body.
  const cancelled = [];
  for (const path of [P.direct, P.oldClaude]) {
    cancelled.push(
      await withKiro(helloThenPause(), async (sent) => {
        const { response } = await execute(path);
        const reader = claudeStream(response, path).getReader();
        const sawText = await readUntil(reader, '"text":"Hello"');
        await reader.cancel("client went away");
        for (let i = 0; i < 50 && !sent[0]?.state?.cancelled; i++) await sleep(10);
        return { path: path.name, sawText, cancelled: !!sent[0]?.state?.cancelled };
      })
    );
  }
  check(
    "5. the client's stream closed mid-answer: Kiro's body is cancelled through createSSEStream and the executor; as on the old path",
    cancelled.every((r) => r.sawText && r.cancelled),
    JSON.stringify(cancelled)
  );
});

// ---- 6. Pings while Kiro is silent --------------------------------------------------------------
// Claude clients keep a stream alive on Anthropic's `event: ping` only. Two parts write them: the
// /v1/messages route's early keepalive (withEarlyStreamKeepalive with ANTHROPIC_PING_FRAME) while
// no answer has started (Kiro's silence before its first frame: thinking is sent as it comes); and
// chatCore's heartbeat (streamingPipeline.ts, after createSSEStream, shape
// from the client's format) once the answer runs. For Kiro the route starts the keepalive after
// 2 s when the client asks for text/event-stream, else (the SDKs send Accept: application/json)
// after TROUTEAI_STREAM_KEEPALIVE_AFTER_MS, 60 s unless set, and passes no interval (2.5 s, 250 ms
// at least); here it starts after 30 ms and pings every 250 ms.
await part("6. pings", async () => {
  // True when what the client read so far ends between whole SSE events (comment lines aside), so
  // the next thing written cannot land inside an event.
  const atEventBoundary = (text: string) => {
    const end = text.lastIndexOf("\n\n");
    const open = end === -1 ? text : text.slice(end + 2);
    return open.split("\n").every((line) => line === "" || line.startsWith(":"));
  };
  const pingsBetweenEvents = (chunks: string[]) =>
    chunks.every(
      (chunk, i) =>
        !chunk.includes("event: ping") ||
        (chunk === PING && atEventBoundary(chunks.slice(0, i).join("")))
    );
  const pingText = new TextDecoder().decode(ANTHROPIC_PING_FRAME);
  check(
    '6. a Claude client\'s heartbeat and early keepalive write the same ping event: event: ping / data {"type":"ping"}',
    shapeForClientFormat("claude") === HEARTBEAT_SHAPES.ANTHROPIC_PING && pingText === PING,
    `${shapeForClientFormat("claude")} ${JSON.stringify(pingText)}`
  );

  // a. Before the answer starts: thinking, then a second of silence before the text; after the
  // text a shorter pause, in which the early keepalive must not ping any more.
  const earlyRuns = [];
  for (const path of [P.direct, P.oldClaude]) {
    earlyRuns.push(
      await withKiro(
        [
          {
            pieces: [
              { bytes: thinkingFrame("Reading the build log first.") },
              { bytes: textFrame("The import path is wrong."), waitMs: 1000 },
              ...closingFrames().map((bytes, i) => ({ bytes, waitMs: i === 0 ? 400 : 0 })),
            ],
          },
        ],
        async () => {
          const handler = (async () => {
            const { response } = await execute(path);
            return new Response(claudeStream(response, path), {
              headers: { "Content-Type": "text/event-stream" },
            });
          })();
          const response = await withEarlyStreamKeepalive(handler, {
            thresholdMs: 30,
            intervalMs: 250,
            keepaliveFrame: ANTHROPIC_PING_FRAME,
          });
          const { chunks, text, error } = await readAll(response.body as ReadableStream);
          const firstReal = chunks.findIndex((c) => c !== PING);
          const events = sseEvents(text).filter((e) => e.event !== "ping");
          return {
            path: path.name,
            status: response.status,
            pingsBeforeAnswer: firstReal,
            pingsAfterAnswer: chunks.slice(firstReal).filter((c) => c.includes("event: ping"))
              .length,
            firstEvent: events[0]?.event ?? null,
            boundaries: pingsBetweenEvents(chunks),
            thinking: thinkingOf(events),
            text: textOf(events),
            stop: stopOf(events)?.stop_reason ?? null,
            last: events[events.length - 1]?.event ?? null,
            error: error ? String(error) : null,
          };
        }
      )
    );
  }
  check(
    "6. thinking, then a second of silence before the text: the thinking reaches the client at once (no early ping, nothing held back), never a ping after it, every ping between whole events, then the whole answer; as on the old path",
    earlyRuns.every(
      (r) =>
        r.status === 200 &&
        r.pingsBeforeAnswer === 0 &&
        r.pingsAfterAnswer === 0 &&
        r.firstEvent === "message_start" &&
        r.boundaries &&
        r.thinking === "Reading the build log first." &&
        r.text === "The import path is wrong." &&
        r.stop === "end_turn" &&
        r.last === "message_stop" &&
        !r.error
    ),
    JSON.stringify(earlyRuns)
  );

  // b. While the answer runs: Kiro stops for 300 ms in the middle of a frame.
  const words = textFrame(" world");
  const half = Math.floor(words.length / 2);
  const pipelineRuns = [];
  for (const path of [P.direct, P.oldClaude]) {
    pipelineRuns.push(
      await withKiro(
        [
          {
            pieces: [
              { bytes: textFrame("Hello") },
              { bytes: words.subarray(0, half) },
              { bytes: words.subarray(half), waitMs: 300 },
              ...closingFrames().map((bytes) => ({ bytes })),
            ],
          },
        ],
        async () => {
          const { response } = await execute(path);
          const streamController = createStreamController({
            clientResponseFormat: path.clientResponseFormat,
          } as never);
          const out = assembleStreamingPipeline({
            providerResponse: response,
            transformStream: createSSEStream({
              targetFormat: "kiro",
              sourceFormat: "claude",
              provider: "kiro",
              model: MODEL,
              body: path.body,
            }),
            streamController,
            createPiiTransform: null,
            clientRawRequestHeaders: null,
            clientResponseFormat: path.clientResponseFormat,
            echoModel: null,
            responseHeaders: {},
          }) as ReadableStream<Uint8Array>;
          const { chunks, text, error } = await readAll(out);
          const hello = chunks.findIndex((c) => c.includes('"text":"Hello"'));
          const world = chunks.findIndex((c) => c.includes('"text":" world"'));
          const events = sseEvents(text).filter((e) => e.event !== "ping");
          return {
            path: path.name,
            pingsInSilence:
              hello >= 0 && world > hello
                ? chunks.slice(hello + 1, world).filter((c) => c === PING).length
                : -1,
            boundaries: pingsBetweenEvents(chunks),
            otherKeepalives: /: keepalive|chat\.completion\.chunk/.test(text),
            text: textOf(events),
            stop: stopOf(events)?.stop_reason ?? null,
            last: events[events.length - 1]?.event ?? null,
            error: error ? String(error) : null,
          };
        }
      )
    );
  }
  check(
    `6. silence mid-answer: chatCore's heartbeat (SSE_HEARTBEAT_INTERVAL_MS, ${SSE_HEARTBEAT_INTERVAL_MS} ms here) pings during the silence, only between whole events, and the answer is unchanged; as on the old path`,
    SSE_HEARTBEAT_INTERVAL_MS === 40 &&
      pipelineRuns.every(
        (r) =>
          r.pingsInSilence >= 3 &&
          r.boundaries &&
          !r.otherKeepalives &&
          r.text === "Hello world" &&
          r.stop === "end_turn" &&
          r.last === "message_stop" &&
          !r.error
      ),
    JSON.stringify(pipelineRuns)
  );
});

// ---- 7. The switch ------------------------------------------------------------------------------
// Anthropic events need both the request's mark and a Claude client to read them.
await part("7. the switch", async () => {
  const marks = [];
  for (const value of [undefined, "1", "0", "false", "off", "no"]) {
    marks.push(`${value ?? "unset"}=${(await kiroRequest(MODEL, value))._answerFormat ?? "none"}`);
  }
  check(
    "7. TROUTEAI_KIRO_CLAUDE_DIRECT unset or 1 marks the Claude request _answerFormat claude; 0, false, off and no do not",
    marks.join(" ") === "unset=claude 1=claude 0=none false=none off=none no=none",
    marks.join(" ")
  );
  const formatOf = (path: Path) =>
    withKiro([stream(textFrame("Hello"), ...closingFrames())], async (sent) => {
      const { response } = await execute(path);
      return { format: answerFormatOf(await response.text()), sentKeys: Object.keys(sent[0].body) };
    });
  const direct = await formatOf(P.direct);
  check(
    "7. marked request and a Claude client: Anthropic events from execute(); the mark never reaches Kiro",
    direct.format === "anthropic" &&
      !direct.sentKeys.includes("_answerFormat") &&
      !direct.sentKeys.includes("_clientLimits"),
    JSON.stringify(direct)
  );
  const off = await formatOf(P.oldClaude);
  check(
    "7. TROUTEAI_KIRO_CLAUDE_DIRECT=0: no _answerFormat, and execute() answers a Claude client in OpenAI chunks",
    P.oldClaude.body._answerFormat === undefined && off.format === "openai",
    JSON.stringify(off)
  );
  const noFormat = await formatOf(P.markedNone);
  const openai = await formatOf(P.markedOpenAI);
  check(
    "7. marked request but no clientResponseFormat (or an OpenAI one): OpenAI chunks, the writer needs both",
    noFormat.format === "openai" && openai.format === "openai",
    JSON.stringify({ noFormat, openai })
  );
});

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
