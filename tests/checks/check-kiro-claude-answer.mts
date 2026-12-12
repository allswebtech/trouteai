// A Kiro answer must reach a Claude Messages client the same way through the direct writer
// (`answerFormat: "claude"`: Anthropic events from translator/response/kiro-to-claude.ts) as
// through the old path (OpenAI chunks from executors/kiro/openaiAnswer.ts, then kiro-to-openai
// and openai-to-claude), and the direct stream must follow the Messages streaming rules exactly.
// Each answer goes through KiroExecutor.transformEventStreamToSSE and the client stream pipeline
// (createSSEStream); the Anthropic SDK's own stream reader builds the Message the client gets.
// The answers: every answer of the fake Kiro of the smoke tests (tests/smoke/mock-kiro.mjs,
// started here on a free 127.0.0.1 port), edge cases written frame by frame, and a seeded random
// corpus delivered in random-size byte chunks. Fake data only; the only network is 127.0.0.1.
// Run from the repository root:
//   sh tests/checks/run.sh check-kiro-claude-answer.mts
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json \
//     tests/checks/check-kiro-claude-answer.mts
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";

const write = (line: string) => process.stdout.write(line + "\n");
// The code under test logs database set-up, usage lines and warnings, some of it while it loads:
// silenced before it is imported, so only this check's lines are printed.
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};
// The only network this check may use is 127.0.0.1 (the fake Kiro). Anything else is refused
// and counted as a failure.
const offHost: string[] = [];
const loopbackFetch = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "127.0.0.1") return loopbackFetch(input, init);
  offHost.push(url.host);
  return Promise.reject(new Error(`this check makes no request to ${url.host}`));
}) as typeof fetch;

const { KiroExecutor } = await import("../../open-sse/executors/kiro.ts");
const { crc32 } = await import("../../open-sse/executors/kiro/eventstream.ts");
const { initTranslators } = await import("../../open-sse/translator/index.ts");
const { createSSEStream } = await import("../../open-sse/utils/stream.ts");
const { parseNonStreamingSSEPayload } =
  await import("../../open-sse/handlers/chatCore/nonStreamingSse.ts");
const { claudeToolUseId } = await import("../../open-sse/translator/response/kiro-to-claude.ts");
const { NON_ANTHROPIC_THINKING_PLACEHOLDER: PLACEHOLDER } =
  await import("../../open-sse/utils/reasoningPlaceholder.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
// A rejection nobody handles would end the run early: it is counted as a failure instead.
const unhandled: string[] = [];
process.on("unhandledRejection", (e) => unhandled.push(String((e as Error)?.message || e)));

// Parsed JSON of SSE events and SDK messages, read field by field.
type Json = any;
type Limits = { stop?: string[]; maxTokens?: number };

const short = (value: unknown, most = 100) => {
  const s = value === undefined ? "missing" : JSON.stringify(value);
  return s.length > most ? `${s.slice(0, most - 3)}...` : s;
};

// ---- Kiro's AWS EventStream frames -------------------------------------------------------------

const enc = new TextEncoder();
// One frame: prelude (total, headers length, CRC), string headers, payload, CRC.
function frame(eventType: string, payload: unknown, messageType = "event"): Uint8Array {
  const headerBytes: number[] = [];
  const headers: Array<[string, string]> = [
    [":message-type", messageType],
    [":content-type", "application/json"],
  ];
  headers.push(
    messageType === "exception" ? [":exception-type", eventType] : [":event-type", eventType]
  );
  for (const [name, value] of headers) {
    const n = enc.encode(name);
    const v = enc.encode(value);
    headerBytes.push(n.length, ...n, 7, v.length >> 8, v.length & 0xff, ...v);
  }
  const body =
    typeof payload === "string" ? enc.encode(payload) : enc.encode(JSON.stringify(payload));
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

const concat = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

type KiroFrame = { type: string; kind: string; payload: Json };
// The frames of an answer, read back here (not with the code under test) for the expectations.
function readFrames(bytes: Uint8Array): KiroFrame[] {
  const out: KiroFrame[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dec = new TextDecoder();
  for (let at = 0; at + 16 <= bytes.length;) {
    const total = view.getUint32(at);
    const headersEnd = at + 12 + view.getUint32(at + 4);
    const headers: Record<string, string> = {};
    for (let h = at + 12; h < headersEnd;) {
      const name = dec.decode(bytes.subarray(h + 1, h + 1 + bytes[h]));
      h += 1 + bytes[h] + 1;
      const length = view.getUint16(h);
      headers[name] = dec.decode(bytes.subarray(h + 2, h + 2 + length));
      h += 2 + length;
    }
    let payload: Json = null;
    try {
      payload = JSON.parse(dec.decode(bytes.subarray(headersEnd, at + total - 4)));
    } catch {
      payload = null;
    }
    const type = headers[":event-type"] || headers[":exception-type"] || "";
    out.push({ type, kind: headers[":message-type"] || "", payload });
    at += total;
  }
  return out;
}
const reasoningTextOf = (p: Json): unknown =>
  p?.text ?? p?.reasoningText?.text ?? p?.reasoningText?.Text;

const K = {
  text: (content: string) => frame("assistantResponseEvent", { content }),
  code: (content: string) => frame("codeEvent", { content }),
  reasoning: (text: string) => frame("reasoningContentEvent", { text }),
  reasoningText: (text: string, upper = false) =>
    frame("reasoningContentEvent", { reasoningText: upper ? { Text: text } : { text } }),
  signature: (signature: string) => frame("reasoningContentEvent", { signature }),
  redacted: (redactedContent: string) => frame("reasoningContentEvent", { redactedContent }),
  tool: (toolUseId: string, name: string, input?: unknown, stop = false) =>
    frame("toolUseEvent", {
      toolUseId,
      name,
      ...(input !== undefined ? { input } : {}),
      ...(stop ? { stop: true } : {}),
    }),
  stop: (toolUseId: string, name: string) => frame("toolUseEvent", { toolUseId, name, stop: true }),
  meta: (stopReason: string, extra: Record<string, unknown> = {}) =>
    frame("metadataEvent", { stopReason, ...extra }),
  context: (contextUsagePercentage: number) =>
    frame("contextUsageEvent", { contextUsagePercentage }),
  metering: () => frame("meteringEvent", { unit: "credit", unitPlural: "credits", usage: 0.01 }),
  metrics: (metrics: Record<string, unknown>) => frame("metricsEvent", metrics),
  messageStop: () => frame("messageStopEvent", {}),
  exception: (type: string, message: string, reason?: string) =>
    frame(type, { message, ...(reason ? { reason } : {}) }, "exception"),
};
const end = (stopReason: string, pct = 0.4) => [K.meta(stopReason), K.context(pct), K.metering()];
const refusalEnd = (category: string, explanation: string) => [
  K.meta("CONTENT_FILTERED", { stopDetails: { refusal: { category, explanation } } }),
  K.context(0.3),
  K.metering(),
];

// ---- fixtures ----------------------------------------------------------------------------------

// What the client must get, where the fixture states it.
type Want = {
  // The tool inputs in order, and the exact input JSON the client assembles for each.
  inputs?: unknown[];
  json?: string[];
  toolNames?: string[];
  // Kiro sends the input as an object that grows: it must stream in more than one piece.
  growing?: boolean;
  thinking?: string;
  signature?: string;
  noThinking?: boolean;
  text?: string;
  stopReason?: string;
  stopSequence?: string;
  stopDetails?: Json;
  errorType?: string;
};
type Fixture = {
  name: string;
  group: "mock" | "edge" | "corpus";
  bytes: Uint8Array;
  model: string;
  thinkingExpected?: boolean;
  limits?: Limits;
  // Byte sizes the body is delivered in (cycled); the whole body at once when absent.
  chunks?: number[];
  // The Claude client's request (the stream pipeline estimates the input tokens from it).
  request: Json;
  want?: Want;
  // The old path is known to get this answer wrong (why): the two paths are not compared.
  oldDiffers?: string;
  // The exact text of each tool input Kiro sends in text pieces (Kiro's pieces are deltas).
  kiroJson?: string[];
};

const claudeRequest = (model: string, prompt: string, limits?: Limits, extra: Json = {}) => ({
  model,
  max_tokens: limits?.maxTokens || 4096,
  stream: true,
  messages: [{ role: "user", content: prompt }],
  ...(limits?.stop ? { stop_sequences: limits.stop } : {}),
  ...extra,
});

// ---- one answer through both paths -------------------------------------------------------------

function bodyOf(bytes: Uint8Array, chunks?: number[]): ReadableStream<Uint8Array> {
  let offset = 0;
  let i = 0;
  return new ReadableStream({
    pull(c) {
      if (offset >= bytes.length) return c.close();
      const size = chunks?.length ? chunks[i++ % chunks.length] : bytes.length;
      c.enqueue(bytes.slice(offset, offset + size));
      offset += size;
    },
  });
}

// A stream that errors after its last event still delivered the events before it: keep them.
async function readAll(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let text = "";
  let error = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += dec.decode(value, { stream: true });
    }
  } catch (e) {
    error = String((e as Error)?.message || e);
  }
  return { text: text + dec.decode(), error };
}

type PathRun = { executorSse: string; clientSse: string };
async function runPath(fx: Fixture, direct: boolean): Promise<PathRun> {
  const upstream = new Response(bodyOf(fx.bytes, fx.chunks), { status: 200 });
  const sse = new KiroExecutor().transformEventStreamToSSE(upstream, fx.model, {
    thinkingExpected: fx.thinkingExpected,
    limits: fx.limits ?? null,
    ...(direct ? { answerFormat: "claude" } : {}),
  });
  const [forText, forClient] = (sse.body as ReadableStream<Uint8Array>).tee();
  const executorSse = new Response(forText).text();
  const client = await readAll(
    forClient.pipeThrough(
      createSSEStream({
        targetFormat: "kiro",
        sourceFormat: "claude",
        provider: "kiro",
        model: fx.model,
        body: fx.request,
      }) as never
    )
  );
  return { executorSse: await executorSse, clientSse: client.text };
}

// A plain copy of what the SDK built. The input of a tool block the SDK has not finished is a
// getter that parses the JSON so far and can throw: that property is recorded as unreadable.
function plain(value: unknown): Json {
  if (value === undefined) return null;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(plain);
  const out: Json = {};
  for (const key of Object.keys(value)) {
    try {
      out[key] = plain((value as Json)[key]);
    } catch (e) {
      out[key] = { unreadable: String((e as Error)?.message || e) };
    }
  }
  return out;
}

type Outcome =
  | { kind: "message"; message: Json }
  | { kind: "error"; error: { type: string | null; message: string }; partial: Json };

// The Message as the Anthropic SDK's stream reader builds it from an SSE text. An error event
// makes the reader throw: the outcome is then the error, with the content it had built so far.
async function sdkOutcome(sse: string, model: string): Promise<Outcome> {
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
    model,
    max_tokens: 4096,
    messages: [{ role: "user", content: "hi" }],
  });
  try {
    return { kind: "message", message: plain(await stream.finalMessage()) };
  } catch (e) {
    const err = e as { type?: string | null; apiMessage?: string | null; message?: string };
    return {
      kind: "error",
      error: { type: err.type ?? null, message: String(err.apiMessage ?? err.message) },
      partial: plain(stream.currentMessage),
    };
  }
}

// ---- the strict Messages stream validator ------------------------------------------------------

type SseEvent = { event: string | null; data: Json };
function parseSse(text: string): { events: SseEvent[]; problems: string[] } {
  const events: SseEvent[] = [];
  const problems: string[] = [];
  let name: string | null = null;
  let data: string[] = [];
  let pending = false;
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (line === "") {
      if (pending) {
        let parsed: Json;
        try {
          parsed = JSON.parse(data.join("\n"));
        } catch {
          problems.push(`data that is not JSON: ${short(data.join("\n"))}`);
        }
        events.push({ event: name, data: parsed });
      }
      name = null;
      data = [];
      pending = false;
      continue;
    }
    if (line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") name = value;
    else if (field === "data") data.push(value);
    else problems.push(`an SSE field "${field}"`);
    pending = true;
  }
  if (pending) problems.push("the last event has no blank line after it (a reader drops it)");
  return { events, problems };
}

const STOP_REASONS = new Set(["end_turn", "tool_use", "max_tokens", "stop_sequence", "refusal"]);
// The Messages API's error types (the SDK's ErrorType), and server_error: the stream pipeline's
// own error for an answer that built no content block (stream.ts, the same for every provider and
// on both paths) has that type. It is not a Messages API type; the pull request names it.
const ERROR_TYPES = new Set([
  "server_error",
  "invalid_request_error",
  "authentication_error",
  "billing_error",
  "permission_error",
  "not_found_error",
  "rate_limit_error",
  "timeout_error",
  "api_error",
  "overloaded_error",
]);
const isEmptyObject = (v: unknown) =>
  !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0;

type OpenBlock = {
  index: number;
  type: string;
  thinkingDeltas: number;
  json: string;
  jsonDeltas: number;
  startInput: Json;
};

function validate(sse: string, model: string): string[] {
  const { events, problems } = parseSse(sse);
  const v = [...problems];
  let started = false;
  let next = 0;
  const open = new Map<number, OpenBlock>();
  let messageDeltas = 0;
  let messageStops = 0;
  let errored = false;
  // Input that is not JSON is allowed only in the last block of an answer that stopped at
  // max_tokens: a tool call the limit cut, as the Messages API sends it.
  let finalStop: unknown = null;
  const badJson: Array<{ index: number; problem: string }> = [];
  const checkToolInput = (b: OpenBlock) => {
    if (b.jsonDeltas > 0) {
      try {
        JSON.parse(b.json);
      } catch {
        badJson.push({
          index: b.index,
          problem: `tool_use block ${b.index}: its input_json_delta pieces are not JSON ${short(b.json)}`,
        });
      }
      if (!isEmptyObject(b.startInput))
        v.push(`tool_use block ${b.index}: start input ${short(b.startInput)} besides its pieces`);
    } else if (!isEmptyObject(b.startInput)) {
      v.push(
        `tool_use block ${b.index}: its input ${short(b.startInput)} is in content_block_start, ` +
          "with no input_json_delta"
      );
    }
  };
  for (const [i, e] of events.entries()) {
    const d = e.data;
    if (!d || typeof d !== "object") continue;
    const type = d.type;
    if (e.event === null) v.push(`event ${i} (${type}): data without an event line`);
    else if (e.event !== type) v.push(`event ${i}: "event: ${e.event}" with data of type ${type}`);
    if (type === "ping") continue;
    if (messageStops > 0) {
      v.push(`${type} after message_stop`);
      continue;
    }
    if (errored && type !== "message_stop") {
      v.push(`${type} after the error event`);
      continue;
    }
    if (!started && type !== "message_start") {
      v.push(`${type} before message_start`);
      if (type !== "error") continue;
    }
    switch (type) {
      case "message_start": {
        if (started) {
          v.push("a second message_start");
          break;
        }
        started = true;
        const m = d.message || {};
        if (!/^msg_[A-Za-z0-9]{24}$/.test(String(m.id))) v.push(`message id ${short(m.id)}`);
        if (m.type !== "message") v.push(`message type ${short(m.type)}`);
        if (m.role !== "assistant") v.push(`message role ${short(m.role)}`);
        if (m.model !== model) v.push(`message model ${short(m.model)}, asked for ${model}`);
        if (!Array.isArray(m.content) || m.content.length !== 0)
          v.push(`message_start content ${short(m.content)}`);
        if (typeof m.usage?.input_tokens !== "number")
          v.push(`message_start usage ${short(m.usage)}`);
        break;
      }
      case "content_block_start": {
        const b = d.content_block || {};
        if (d.index !== next) v.push(`block index ${d.index} where ${next} comes next`);
        next = (typeof d.index === "number" ? d.index : next) + 1;
        if (open.size > 0)
          v.push(`block ${d.index} started while block ${[...open.keys()].join(",")} is open`);
        if (b.type === "text") {
          if (b.text !== "") v.push(`text block ${d.index} starts with text`);
        } else if (b.type === "thinking") {
          if (b.thinking !== "") v.push(`thinking block ${d.index} starts with thinking`);
        } else if (b.type === "redacted_thinking") {
          if (typeof b.data !== "string") v.push(`redacted_thinking block ${d.index} without data`);
        } else if (b.type === "tool_use") {
          if (!/^toolu_/.test(String(b.id))) v.push(`tool_use id ${short(b.id)}`);
          if (typeof b.name !== "string") v.push(`tool_use block ${d.index} without a name`);
        } else {
          v.push(`block ${d.index} of type ${short(b.type)}`);
        }
        open.set(d.index, {
          index: d.index,
          type: b.type,
          thinkingDeltas: 0,
          json: "",
          jsonDeltas: 0,
          startInput: b.input,
        });
        break;
      }
      case "content_block_delta": {
        const block = open.get(d.index);
        if (!block) {
          v.push(`a delta for block ${d.index}, which is not open`);
          break;
        }
        const t = d.delta?.type;
        const fits =
          block.type === "text"
            ? t === "text_delta" && typeof d.delta.text === "string"
            : block.type === "thinking"
              ? (t === "thinking_delta" && typeof d.delta.thinking === "string") ||
                (t === "signature_delta" && typeof d.delta.signature === "string")
              : block.type === "tool_use"
                ? t === "input_json_delta" && typeof d.delta.partial_json === "string"
                : false;
        if (!fits) v.push(`${short(t)} in ${block.type} block ${d.index}`);
        if (t === "thinking_delta") block.thinkingDeltas++;
        if (t === "signature_delta" && block.thinkingDeltas === 0)
          v.push(`signature_delta before any thinking_delta in block ${d.index}`);
        if (t === "input_json_delta") {
          block.json += d.delta.partial_json;
          block.jsonDeltas++;
        }
        break;
      }
      case "content_block_stop": {
        const block = open.get(d.index);
        if (!block) {
          v.push(`content_block_stop for block ${d.index}, which is not open`);
          break;
        }
        open.delete(d.index);
        if (block.type === "tool_use") checkToolInput(block);
        break;
      }
      case "message_delta": {
        messageDeltas++;
        if (messageDeltas > 1) v.push("a second message_delta");
        if (open.size > 0)
          v.push(`message_delta while block ${[...open.keys()].join(",")} is open`);
        const reason = d.delta?.stop_reason;
        finalStop = reason;
        const sequence = d.delta?.stop_sequence;
        if (!STOP_REASONS.has(reason)) v.push(`stop_reason ${short(reason)}`);
        if (reason === "stop_sequence" ? typeof sequence !== "string" : sequence != null)
          v.push(`stop_sequence ${short(sequence)} with stop_reason ${reason}`);
        if (typeof d.usage?.output_tokens !== "number")
          v.push(`message_delta usage ${short(d.usage)}`);
        break;
      }
      case "message_stop":
        messageStops++;
        if (!errored && messageDeltas !== 1)
          v.push(`message_stop after ${messageDeltas} message_delta events`);
        break;
      case "error":
        if (messageDeltas > 0) v.push("an error after message_delta");
        errored = true;
        if (!ERROR_TYPES.has(d.error?.type) || typeof d.error?.message !== "string")
          v.push(`an error event of type ${short(d.error?.type)}: ${short(d.error?.message, 60)}`);
        break;
      default:
        v.push(`an event of type ${short(type)}`);
    }
  }
  if (!started) v.push("no message_start");
  if (!errored) {
    for (const block of open.values()) v.push(`block ${block.index} never stopped`);
    if (messageDeltas !== 1) v.push(`${messageDeltas} message_delta events`);
    if (messageStops !== 1) v.push(`${messageStops} message_stop events`);
  }
  for (const bad of badJson)
    if (!(finalStop === "max_tokens" && bad.index === next - 1)) v.push(bad.problem);
  return v;
}

// ---- reading the client streams ----------------------------------------------------------------

const eventsOf = (sse: string): Json[] =>
  parseSse(sse)
    .events.map((e) => e.data)
    .filter((d) => d && typeof d === "object");
type ToolBlock = { index: number; id: string; startInput: Json; pieces: string[]; done: boolean };
function toolBlocksOf(events: Json[]): ToolBlock[] {
  const blocks = new Map<number, ToolBlock>();
  for (const e of events) {
    if (e.type === "content_block_start" && e.content_block?.type === "tool_use")
      blocks.set(e.index, {
        index: e.index,
        id: e.content_block.id,
        startInput: e.content_block.input,
        pieces: [],
        done: false,
      });
    const block = blocks.get(e.index);
    if (block && e.type === "content_block_delta" && e.delta?.type === "input_json_delta")
      block.pieces.push(e.delta.partial_json);
    if (block && e.type === "content_block_stop") block.done = true;
  }
  return [...blocks.values()];
}
function thinkingBlocksOf(events: Json[]): Array<{ index: number; deltas: string[] }> {
  const blocks = new Map<number, { index: number; deltas: string[] }>();
  for (const e of events) {
    if (e.type === "content_block_start" && e.content_block?.type === "thinking")
      blocks.set(e.index, { index: e.index, deltas: [] });
    if (e.type === "content_block_delta") blocks.get(e.index)?.deltas.push(e.delta?.type);
  }
  return [...blocks.values()];
}
const messageDeltaOf = (events: Json[]) => events.find((e) => e.type === "message_delta");
const textOf = (m: Json) =>
  (m?.content || [])
    .filter((b: Json) => b.type === "text")
    .map((b: Json) => b.text)
    .join("");

// ---- comparing the two paths -------------------------------------------------------------------

const sortKeys = (value: Json): Json => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out: Json = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeys(value[key]);
    return out;
  }
  return value;
};
// Values are compared as parsed JSON: key order is not part of it.
const same = (a: unknown, b: unknown) =>
  JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
function differences(a: Json, b: Json, at = "", out: string[] = []): string[] {
  if (out.length >= 3 || same(a, b)) return out;
  const objects = a && b && typeof a === "object" && typeof b === "object";
  if (objects && Array.isArray(a) === Array.isArray(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)]))
      differences(a[key], b[key], at ? `${at}.${key}` : key, out);
    return out;
  }
  out.push(`${at || "outcome"}: new ${short(a, 70)}, old ${short(b, 70)}`);
  return out;
}

// The differences allowed between the two paths, and why:
// 1. message ids (each answer gets its own);
// 2. tool_use ids: the old path passes Kiro's own id on, the direct writer writes it as the
//    Messages API does (claudeToolUseId), so the old one is mapped before comparing;
// 3. ids of tool calls a model wrote as `<invoke>` text, which both paths make at random
//    (extractXmlInvokeBlocks): compared by their order;
// 4. an empty thinking signature, which the direct writer starts every thinking block with and
//    the old path leaves out;
// 5. tool inputs (and every other value) compared as parsed JSON;
// 6. for an answer that failed, the content the SDK had built when the error came is compared
//    without tool inputs, and only up to the first tool call the direct writer had not finished:
//    the old path sends object-form input only at Kiro's messageStopEvent or the end, and Read
//    input and every tool block's stop only at the end, so before an error it has not sent
//    them, while the direct writer finishes each tool call at Kiro's stop frame and holds what
//    follows an unfinished one until it is complete. The caller never gets a failed answer
//    (finalMessage() rejects).
function normalize(outcome: Outcome, old: boolean, cutAfter: number): Json {
  const xmlIds = new Map<string, string>();
  const failedAnswer = outcome.kind === "error";
  const message = (m: Json) => {
    if (!m || typeof m !== "object") return m;
    let content = Array.isArray(m.content) ? m.content : [];
    if (failedAnswer && cutAfter >= 0) content = content.slice(0, cutAfter + 1);
    const out = { ...m, id: "msg_ID" };
    out.content = content.map((b: Json) => {
      const block = { ...b };
      if (block.type === "tool_use") {
        let id = String(block.id);
        if (old) id = claudeToolUseId(id);
        if (/^toolu_xml_[0-9a-f]{32}$/.test(id)) {
          if (!xmlIds.has(id)) xmlIds.set(id, `toolu_xml_#${xmlIds.size + 1}`);
          id = xmlIds.get(id) as string;
        }
        block.id = id;
        if (failedAnswer) delete block.input;
      }
      if (block.type === "thinking" && !block.signature) delete block.signature;
      return block;
    });
    return out;
  };
  return outcome.kind === "message"
    ? { message: message(outcome.message) }
    : { error: outcome.error, partial: message(outcome.partial) };
}

// Differences the direct writer makes on purpose (the pull request lists them), each taken over
// into the old path's normalized outcome only where its condition holds:
// 7. a client tool named proxy_...: the old path cut that prefix off (a rule for Claude OAuth
//    upstreams); the direct writer gives the name back as the client sent it;
// 8. a thinking block with no thinking text, only a signature (the reasoning was only the
//    internal placeholder): the direct writer leaves it out, a signature only follows reasoning;
// 9. an answer the client's stop sequences or max_tokens cut (`limited`): the old path lost tool
//    input that came after the cut (object-form input, sent only at Kiro's message stop, and
//    pieces Kiro sent while the reader finished the answer), the direct writer has it. Taken over
//    only where the old path's input JSON is the start of the direct writer's.
// 10. an answer that holds tool calls and was cut by a token limit (Kiro's stop reason, or the
//     client's max_tokens) or refused by Kiro: the old path said tool_use, so a cut-off tool call
//     ran; the direct writer says max_tokens or refusal, as the Messages API does.
type Streams = {
  limited: boolean;
  maxTokens: boolean;
  kiroStops: string[];
  newTools: ToolBlock[];
  oldTools: ToolBlock[];
};
function reconcile(a: Json, b: Json, streams: Streams): void {
  const nm = a.message ?? a.partial;
  const om = b.message ?? b.partial;
  if (!Array.isArray(nm?.content) || !Array.isArray(om?.content)) return;
  const signatureOnly = (x: Json) => x?.type === "thinking" && !x.thinking;
  if (!nm.content.some(signatureOnly))
    om.content = om.content.filter((x: Json) => !signatureOnly(x));
  const hasTool = nm.content.some((x: Json) => x?.type === "tool_use");
  const kiroSaid = (...reasons: string[]) => streams.kiroStops.some((r) => reasons.includes(r));
  const cut =
    nm.stop_reason === "max_tokens" &&
    (streams.maxTokens || kiroSaid("MAX_TOKENS", "MAX_OUTPUT_TOKENS", "LENGTH"));
  const refused =
    nm.stop_reason === "refusal" && kiroSaid("CONTENT_FILTERED", "GUARDRAIL_INTERVENED");
  if (hasTool && om.stop_reason === "tool_use" && (cut || refused)) {
    om.stop_reason = nm.stop_reason;
    om.stop_details = nm.stop_details;
  }
  const jsonOf = (tools: ToolBlock[], id: string, old: boolean) => {
    const block = tools.find((t) => (old ? claudeToolUseId(String(t.id)) : String(t.id)) === id);
    return block ? block.pieces.join("") : null;
  };
  om.content.forEach((ob: Json, i: number) => {
    const nb = nm.content[i];
    if (ob?.type !== "tool_use" || nb?.type !== "tool_use" || ob.id !== nb.id) return;
    if (/^proxy_./.test(String(nb.name)) && ob.name === String(nb.name).slice(6)) ob.name = nb.name;
    if (!streams.limited) return;
    const newJson = jsonOf(streams.newTools, String(nb.id), false);
    const oldJson = jsonOf(streams.oldTools, String(ob.id), true);
    // (The Read tool's shim turns the old path's missing input into "{}".)
    const lost = oldJson !== null && (oldJson.trim() === "" || oldJson === "{}");
    if (newJson !== null && oldJson !== null && (newJson.startsWith(oldJson) || lost))
      ob.input = nb.input;
  });
}

// ---- the fake Kiro of the smoke tests ----------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");

async function freePort(): Promise<number> {
  for (;;) {
    const port = await new Promise<number>((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const { port: p } = server.address() as AddressInfo;
        server.close(() => resolve(p));
      });
    });
    // Other tests use these two.
    if (port !== 20995 && port !== 8796) return port;
  }
}

function startMock(port: number): Promise<ChildProcess> {
  const script = path.join(repoRoot, "tests/smoke/mock-kiro.mjs");
  const child = spawn(process.execPath, [script, String(port)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  return new Promise((resolve, reject) => {
    let seen = "";
    const fail = (why: string) => {
      child.kill();
      reject(new Error(`the fake Kiro (pid ${child.pid}, port ${port}) ${why}: ${seen.slice(0, 200)}`));
    };
    // Its start line or its exit ends the wait; the bound is only for a child that hangs. A fixed
    // 15 s was too short on a loaded computer (5 Dec 2026: load 40, no start line in 15 s).
    const timer = setTimeout(() => fail("gave no start line in 120 s"), 120_000);
    child.stdout?.on("data", (b) => {
      seen += String(b);
      if (seen.includes("mock kiro on")) {
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.stderr?.on("data", (b) => {
      seen += String(b);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`the fake Kiro (pid ${child.pid}, port ${port}) exited (${code}) before its start line: ${seen.slice(0, 200)}`));
    });
  });
}

const spec = (name: string, properties: Record<string, unknown> = {}) => ({
  toolSpecification: {
    name,
    description: `The ${name} tool`,
    inputSchema: { json: { type: "object", properties } },
  },
});
const SPECS = {
  bash: spec("Bash", { command: { type: "string" }, description: { type: "string" } }),
  read: spec("Read", { file_path: { type: "string" } }),
  agent: spec("Agent", {
    description: { type: "string" },
    prompt: { type: "string" },
    subagent_type: { type: "string" },
    run_in_background: { type: "boolean" },
  }),
  weather: spec("get_weather", { city: { type: "string" } }),
  time: spec("get_time", { city: { type: "string" } }),
};
const MOCK_MODEL = "claude-sonnet-5";
type MockAsk = {
  name: string;
  content: string;
  tools?: unknown[];
  thinking?: boolean;
  thinkingExpected?: boolean;
  limits?: Limits;
  toolResult?: string;
  images?: unknown[];
  want?: Want;
};
// The request the request builder sends Kiro for one answer of the fake Kiro.
function kiroRequest(ask: MockAsk, n: number) {
  const context: Json = {};
  if (ask.tools) context.tools = ask.tools;
  if (ask.toolResult)
    context.toolResults = [
      { toolUseId: "toolu_bdrk_mock_x", status: "success", content: [{ text: ask.toolResult }] },
    ];
  const user = { content: ask.content, modelId: MOCK_MODEL, origin: "AI_EDITOR" };
  return {
    conversationState: {
      chatTriggerType: "MANUAL",
      conversationId: `check-kiro-claude-answer-${n}`,
      currentMessage: {
        userInputMessage: {
          ...user,
          ...(Object.keys(context).length ? { userInputMessageContext: context } : {}),
          ...(ask.images ? { images: ask.images } : {}),
        },
      },
      history: ask.toolResult
        ? [
            { userInputMessage: user },
            {
              assistantResponseMessage: {
                content: "(empty)",
                toolUses: [{ toolUseId: "toolu_bdrk_mock_x", name: "tool", input: {} }],
              },
            },
          ]
        : [],
    },
    ...(ask.thinking
      ? {
          additionalModelRequestFields: {
            thinking: { type: "adaptive" },
            output_config: { effort: "high" },
          },
        }
      : {}),
  };
}

const MOCK_ASKS: MockAsk[] = [
  { name: "PLAIN", content: "Say the word. MOCK-PLAIN-c1", want: { stopReason: "end_turn" } },
  { name: "THINKING turn 1", content: "Think first. MOCK-THINKING-c1", thinking: true },
  {
    name: "TOOL",
    content: "Run it. MOCK-TOOL-c1",
    tools: [SPECS.bash],
    want: { stopReason: "tool_use" },
  },
  {
    name: "TOOL (tool result)",
    content: "Run it. MOCK-TOOL-c2",
    tools: [SPECS.bash],
    toolResult: "TOOL-OUT-c2",
  },
  {
    name: "PARALLEL",
    content: "Read and run. MOCK-PARALLEL-c1 FILE=/tmp/trouteai-check/notes.txt",
    tools: [SPECS.read, SPECS.bash],
    want: { stopReason: "tool_use" },
  },
  { name: "FAILTOOL", content: "List it. MOCK-FAILTOOL-c1", tools: [SPECS.bash] },
  {
    name: "IMAGE (asks for Read)",
    content: "Look at the picture. MOCK-IMAGE-c1 FILE=/tmp/trouteai-check/picture.png",
    tools: [SPECS.read],
  },
  { name: "COMPACT", content: "Talk a little. MOCK-COMPACT-c1" },
  { name: "REFUSAL", content: "Do the thing. MOCK-REFUSAL-c1", want: { stopReason: "refusal" } },
  { name: "SLOW", content: "Take your time. MOCK-SLOW-c1" },
  // Claude Code's max_tokens run asks for 40 tokens (CLAUDE_CODE_MAX_OUTPUT_TOKENS=40).
  {
    name: "MAXTOK",
    content: "Count. MOCK-MAXTOK-c1",
    limits: { maxTokens: 40 },
    want: { stopReason: "max_tokens" },
  },
  { name: "SUBAGENT", content: "Delegate it. MOCK-SUBAGENT-c1", tools: [SPECS.agent] },
  {
    name: "SUBAGENT (sub-agent result)",
    content: "Delegate it. MOCK-SUBAGENT-c2",
    tools: [SPECS.agent],
    toolResult: "SUBAGENT-OK",
  },
  { name: "SUBRUN", content: "Reply with the answer you get. MOCK-SUBRUN-c1" },
  { name: "NONSTREAM", content: "Answer. MOCK-NONSTREAM-c1" },
  {
    name: "compaction summary",
    content:
      "MOCK-COMPACT-c2 we talked.\n\nYour task is to create a detailed summary of the " +
      "conversation so far, with the user's requests.",
  },
  {
    name: "MIDSTREAM-EXCEPTION",
    content: "Answer please. MOCK-MIDSTREAM-EXCEPTION-c1",
    want: { errorType: "api_error" },
  },
  { name: "CUTOFF", content: "Answer please. MOCK-CUTOFF-c1", want: { errorType: "api_error" } },
  {
    name: "EXCEPTION-FIRST",
    content: "Answer please. MOCK-EXCEPTION-FIRST-c1",
    want: { errorType: "api_error" },
  },
  {
    name: "THINK-REFUSE with the thinking directive",
    content: "<thinking_mode>enabled</thinking_mode>\n\nAnswer please. MOCK-THINK-REFUSE-c1",
    thinking: true,
    thinkingExpected: true,
    want: { stopReason: "refusal" },
  },
  { name: "THINK-REFUSE without the directive", content: "Answer please. MOCK-THINK-REFUSE-c2" },
  {
    name: "an image in the message",
    content: "Describe the picture",
    images: [{ format: "png", source: { bytes: "iVBORw0KGgo=" } }],
  },
  {
    name: "weather in Paris (tools)",
    content: "What is the weather in Paris?",
    tools: [SPECS.weather],
    want: { stopReason: "tool_use" },
  },
  {
    name: "weather in Paris (tool result)",
    content: "What is the weather in Paris?",
    tools: [SPECS.weather],
    toolResult: "Sunny, 21",
  },
  { name: "time in Tokyo", content: "What is the time in Tokyo?", tools: [SPECS.time] },
  {
    name: "time in Tokyo (tool result)",
    content: "What is the time in Tokyo?",
    tools: [SPECS.time],
    toolResult: "09:41",
  },
  { name: "17 * 23 with thinking", content: "What is 17 * 23?", thinking: true },
  { name: "17 * 23 without thinking", content: "What is 17 * 23?" },
  { name: "add 9 with thinking", content: "Now add 9 to it", thinking: true },
  { name: "upper case", content: "Say hello world in upper case" },
  { name: "primary colour", content: "Name a primary colour" },
  { name: "count 1 to 5", content: "Count from 1 to 5" },
  {
    name: "STOPHERE with stop sequences",
    content: "Repeat after me: alpha beta STOPHERE gamma delta",
    limits: { stop: ["STOPHERE"] },
    want: { stopReason: "stop_sequence", stopSequence: "STOPHERE" },
  },
  {
    name: "numbers 1 to 300 with max_tokens 50",
    content: "Write the numbers from 1 to 300",
    limits: { maxTokens: 50 },
    want: { stopReason: "max_tokens" },
  },
  { name: "pong", content: "Reply with pong" },
  { name: "default", content: "Hello there" },
];

// What the client must get of a fake Kiro answer, read from its frames: the text (up to the
// first stop sequence) and a refusal's stop_details.
function mockWant(ask: MockAsk, bytes: Uint8Array): Want {
  const frames = readFrames(bytes);
  const want: Want = { ...ask.want };
  const refusal = frames.find((f) => f.type === "metadataEvent")?.payload?.stopDetails?.refusal;
  if (refusal)
    want.stopDetails = {
      type: "refusal",
      category: String(refusal.category).toLowerCase(),
      explanation: refusal.explanation,
    };
  let text = frames
    .filter((f) => f.type === "assistantResponseEvent")
    .map((f) => String(f.payload?.content ?? ""))
    .join("");
  for (const stop of ask.limits?.stop || []) text = text.split(stop)[0];
  if (text && !ask.limits?.maxTokens && !ask.thinkingExpected) want.text = text;
  return want;
}

async function mockFixtures(): Promise<{ fixtures: Fixture[]; problem: string }> {
  let child: ChildProcess | null = null;
  const stop = () => child?.kill();
  process.once("exit", stop);
  try {
    const port = await freePort();
    child = await startMock(port);
    const answers = await Promise.all(
      MOCK_ASKS.map(async (ask, n) => {
        const res = await fetch(`http://127.0.0.1:${port}/generateAssistantResponse`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(kiroRequest(ask, n)),
          // A fake Kiro that stops answering must not hang the run.
          signal: AbortSignal.timeout(60000),
        });
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (res.status !== 200) throw new Error(`${ask.name}: HTTP ${res.status}`);
        return bytes;
      })
    );
    const fixtures = MOCK_ASKS.map((ask, n): Fixture => ({
      name: ask.name,
      group: "mock",
      bytes: answers[n],
      model: MOCK_MODEL,
      thinkingExpected: ask.thinkingExpected,
      limits: ask.limits,
      // In 16 KiB pieces, about what one network read hands on.
      chunks: [16384],
      request: claudeRequest(MOCK_MODEL, ask.content, ask.limits, {
        ...(ask.tools ? { tools: [{ name: "Bash", input_schema: { type: "object" } }] } : {}),
        ...(ask.thinking ? { thinking: { type: "adaptive" } } : {}),
      }),
      want: mockWant(ask, answers[n]),
    }));
    return { fixtures, problem: "" };
  } catch (e) {
    return { fixtures: [], problem: String((e as Error)?.message || e) };
  } finally {
    stop();
    process.removeListener("exit", stop);
  }
}

// ---- edge cases, frame by frame ----------------------------------------------------------------

const EDGE_MODEL = "claude-sonnet-5";
const SIG = `EDGESIG${"s".repeat(600)}`;
const edge: Fixture[] = [];
type EdgeOptions = {
  limits?: Limits;
  thinkingExpected?: boolean;
  want?: Want;
  model?: string;
  oldDiffers?: string;
};
function addEdge(name: string, frames: Uint8Array[], o: EdgeOptions = {}) {
  const model = o.model || EDGE_MODEL;
  edge.push({
    name,
    group: "edge",
    bytes: concat(frames),
    model,
    limits: o.limits,
    thinkingExpected: o.thinkingExpected,
    request: claudeRequest(model, `edge case: ${name}`, o.limits),
    want: o.want,
    oldDiffers: o.oldDiffers,
  });
}
// A Kiro tool call id: "tooluse_" and 22 letters and digits.
const kiroId = (tail: string) => `tooluse_${tail.padEnd(22, "x").slice(0, 22)}`;

{
  const id = kiroId("strings");
  addEdge(
    "tool input as string fragments",
    [
      K.text("Listing it."),
      K.tool(id, "Bash", '{"comm'),
      K.tool(id, "Bash", 'and":"ls -la /tmp",'),
      K.tool(id, "Bash", '"description":"List the folder"}'),
      K.stop(id, "Bash"),
      ...end("TOOL_USE"),
    ],
    {
      want: {
        inputs: [{ command: "ls -la /tmp", description: "List the folder" }],
        json: ['{"command":"ls -la /tmp","description":"List the folder"}'],
        text: "Listing it.",
        stopReason: "tool_use",
      },
    }
  );
}
{
  const id = kiroId("growing");
  const last = { command: "cat /home/user/notes.txt", description: "Show the notes" };
  addEdge(
    "tool input as a growing object",
    [
      K.tool(id, "Bash", { command: "cat /ho" }),
      K.tool(id, "Bash", { command: "cat /home/user" }),
      K.tool(id, "Bash", { command: "cat /home/user/notes.txt" }),
      K.tool(id, "Bash", last),
      K.stop(id, "Bash"),
      ...end("TOOL_USE"),
    ],
    { want: { inputs: [last], json: [JSON.stringify(last)], growing: true } }
  );
}
{
  const id = kiroId("intkey");
  addEdge(
    "growing object with an integer-like key arriving later",
    [
      K.tool(id, "Edit", { b: "x" }),
      K.tool(id, "Edit", { b: "xy", "2": "z" }),
      K.stop(id, "Edit"),
      ...end("TOOL_USE"),
    ],
    { want: { inputs: [{ b: "xy", "2": "z" }], json: ['{"b":"xy","2":"z"}'], growing: true } }
  );
}
{
  const id = kiroId("nested");
  const last = {
    edits: [
      { old: "ab", new: "cd" },
      { old: "xy", new: [1, 2] },
    ],
    dry: true,
  };
  addEdge(
    "nested objects and arrays growing",
    [
      K.tool(id, "Edit", { edits: [{ old: "a" }] }),
      K.tool(id, "Edit", { edits: [{ old: "ab", new: "c" }] }),
      K.tool(id, "Edit", { edits: [{ old: "ab", new: "cd" }, { old: "x" }] }),
      K.tool(id, "Edit", {
        edits: [
          { old: "ab", new: "cd" },
          { old: "xy", new: [1] },
        ],
      }),
      K.tool(id, "Edit", last),
      K.stop(id, "Edit"),
      ...end("TOOL_USE"),
    ],
    { want: { inputs: [last], json: [JSON.stringify(last)], growing: true } }
  );
}
{
  const id = kiroId("emptystop");
  addEdge(
    'object, then a frame with input "" and stop',
    [
      K.tool(id, "Read", { file_path: "/a" }),
      K.tool(id, "Read", { file_path: "/a/b.txt" }),
      K.tool(id, "Read", "", true),
      ...end("TOOL_USE"),
    ],
    { want: { inputs: [{ file_path: "/a/b.txt" }], json: ['{"file_path":"/a/b.txt"}'] } }
  );
}
{
  const id = kiroId("whitespace");
  addEdge(
    "object, then whitespace-only input",
    [
      K.tool(id, "Glob", { pattern: "*.t" }),
      K.tool(id, "Glob", { pattern: "*.ts" }),
      K.tool(id, "Glob", "  \n"),
      K.stop(id, "Glob"),
      ...end("TOOL_USE"),
    ],
    { want: { inputs: [{ pattern: "*.ts" }], json: ['{"pattern":"*.ts"}'], growing: true } }
  );
}
{
  const id = kiroId("prefix");
  addEdge(
    "a string fragment that is a prefix of the object JSON",
    [
      K.tool(id, "Bash", '{"command":"ls'),
      K.tool(id, "Bash", { command: "ls -la" }),
      K.stop(id, "Bash"),
      ...end("TOOL_USE"),
    ],
    { want: { inputs: [{ command: "ls -la" }], json: ['{"command":"ls -la"}'] } }
  );
}
{
  const id = kiroId("emoji");
  const last = { text: "héllo 😀 wörld" };
  addEdge(
    "unicode and an emoji split as a lone surrogate, then the whole character",
    [
      K.text("Grüße \ud83d"),
      K.text("\ude00 fertig"),
      K.tool(id, "Write", { text: "héllo \ud83d" }),
      K.tool(id, "Write", last),
      K.stop(id, "Write"),
      ...end("TOOL_USE"),
    ],
    {
      want: {
        inputs: [last],
        json: [JSON.stringify(last)],
        growing: true,
        text: "Grüße 😀 fertig",
      },
    }
  );
}
{
  const a = kiroId("escapes");
  const b = kiroId("rawhalves");
  addEdge(
    "an emoji split inside string fragments (as escapes and as raw halves)",
    [
      K.tool(a, "Write", '{"t":"\\ud83d'),
      K.tool(a, "Write", '\\ude00 ok"}'),
      K.stop(a, "Write"),
      K.tool(b, "Write", '{"u":"'),
      K.tool(b, "Write", "\ud83d"),
      K.tool(b, "Write", '\ude00"}'),
      K.stop(b, "Write"),
      ...end("TOOL_USE"),
    ],
    {
      want: {
        inputs: [{ t: "😀 ok" }, { u: "😀" }],
        json: ['{"t":"\\ud83d\\ude00 ok"}', '{"u":"😀"}'],
      },
    }
  );
}
{
  const a = kiroId("noinputstop");
  const b = kiroId("noinputend");
  addEdge(
    "tools without input (input becomes {})",
    [K.tool(a, "ListFiles"), K.stop(a, "ListFiles"), K.tool(b, "Status"), ...end("TOOL_USE")],
    { want: { inputs: [{}, {}], json: ["{}", "{}"] } }
  );
}
{
  const a = kiroId("several1");
  const b = kiroId("several2");
  const c = kiroId("several3");
  addEdge(
    "several tool calls in one answer",
    [
      K.text("Three things at once."),
      K.tool(a, "Bash", '{"command":'),
      K.tool(a, "Bash", '"pwd"}'),
      K.stop(a, "Bash"),
      K.tool(b, "Read", { file_path: "/repo/README.md" }),
      K.stop(b, "Read"),
      K.tool(c, "ListFiles"),
      K.stop(c, "ListFiles"),
      ...end("TOOL_USE"),
    ],
    {
      want: {
        inputs: [{ command: "pwd" }, { file_path: "/repo/README.md" }, {}],
        json: ['{"command":"pwd"}', '{"file_path":"/repo/README.md"}', "{}"],
        stopReason: "tool_use",
      },
    }
  );
}
// Only the exact name "Read" is Claude Code's Read: another client's lowercase `read` (OpenCode
// writes `filePath`, pi writes `path`) gets its input as Kiro sent it, never moved into file_path.
for (const [client, input] of [
  ["OpenCode", { filePath: "/a.txt" }],
  ["pi", { path: "/a.txt" }],
] as const) {
  const id = kiroId(`lowread${client}`);
  addEdge(
    `a lowercase read tool (${client}) keeps its own path field`,
    [K.tool(id, "read", input), K.stop(id, "read"), ...end("TOOL_USE")],
    {
      want: { inputs: [input], json: [JSON.stringify(input)], toolNames: ["read"] },
      oldDiffers: "it names the tool Read and moves the path into file_path, as for Claude Code",
    }
  );
}
{
  const id = kiroId("readlimit");
  addEdge(
    "Claude Code's Read keeps file_path and limit",
    [
      K.tool(id, "Read", { file_path: "/a.txt", limit: 10 }),
      K.stop(id, "Read"),
      ...end("TOOL_USE"),
    ],
    { want: { inputs: [{ file_path: "/a.txt", limit: 10 }], toolNames: ["Read"] } }
  );
}
{
  const id = kiroId("nostop");
  addEdge(
    "a tool call without a stop frame, followed by text",
    [K.tool(id, "Bash", '{"command":"make"}'), K.text("Started the build."), ...end("TOOL_USE")],
    {
      want: {
        inputs: [{ command: "make" }],
        json: ['{"command":"make"}'],
        text: "Started the build.",
      },
    }
  );
}
{
  const a = kiroId("between1");
  const b = kiroId("between2");
  addEdge(
    "text between two tool calls",
    [
      K.text("First:"),
      K.tool(a, "Bash", '{"command":"ls"}', true),
      K.text("Then:"),
      K.tool(b, "Bash", '{"command":"pwd"}'),
      K.stop(b, "Bash"),
      ...end("TOOL_USE"),
    ],
    {
      want: {
        inputs: [{ command: "ls" }, { command: "pwd" }],
        json: ['{"command":"ls"}', '{"command":"pwd"}'],
        text: "First:Then:",
      },
    }
  );
}
addEdge(
  "<invoke> written as text (closed)",
  [
    K.text('Calling <invoke name="X"><parameter name="y">1</parameter></invoke> now'),
    ...end("END_TURN"),
  ],
  // A Claude model on Kiro sends its tool calls as tool frames only: this is prose.
  {
    want: {
      text: 'Calling <invoke name="X"><parameter name="y">1</parameter></invoke> now',
      stopReason: "end_turn",
    },
  }
);
addEdge(
  "<invoke> written as text over three frames (closed)",
  [
    K.text("Let me look. "),
    K.text('<invoke name="X">'),
    K.text('<parameter name="y">1</parameter>'),
    K.text("</invoke>"),
    ...end("END_TURN"),
  ],
  {
    want: {
      text: 'Let me look. <invoke name="X"><parameter name="y">1</parameter></invoke>',
      stopReason: "end_turn",
    },
  }
);
addEdge(
  "<invoke> written as text (unclosed)",
  [K.text('Before <invoke name="X"><parameter name="y">1'), ...end("END_TURN")],
  { want: { text: 'Before <invoke name="X"><parameter name="y">1', stopReason: "end_turn" } }
);
addEdge(
  "the internal reasoning placeholder as reasoning, then a signature",
  [K.reasoning(PLACEHOLDER), K.signature(SIG), K.text("Hello"), ...end("END_TURN")],
  { want: { noThinking: true, text: "Hello" } }
);
addEdge(
  "the internal reasoning placeholder in the text",
  [K.text(`${PLACEHOLDER}\n\nHello`), K.text(PLACEHOLDER), K.text(" again"), ...end("END_TURN")],
  { want: { text: "\n\nHello again" } }
);
{
  const id = kiroId("read");
  addEdge(
    "a Read tool call (its input is checked as a whole)",
    [
      K.tool(id, "Read", '{"file_path":"/repo/a.ts","offset":"-5",'),
      K.tool(id, "Read", '"limit":"25999","pages":"1-3"}'),
      K.stop(id, "Read"),
      ...end("TOOL_USE"),
    ],
    {
      want: {
        inputs: [{ file_path: "/repo/a.ts", offset: 0, limit: 2000 }],
        json: ['{"file_path":"/repo/a.ts","offset":0,"limit":2000}'],
      },
    }
  );
}
addEdge(
  "reasoning text in its three payload forms, then the signature",
  [
    K.reasoning("plan: "),
    K.reasoningText("read the file"),
    K.reasoningText(", then edit it", true),
    K.signature(SIG),
    K.text("Done."),
    ...end("END_TURN"),
  ],
  { want: { thinking: "plan: read the file, then edit it", signature: SIG, text: "Done." } }
);
addEdge(
  "reasoning with a signature, then redacted reasoning",
  [
    K.reasoning("short plan"),
    K.signature(SIG),
    K.redacted("RU5DUllQVEVE"),
    K.text("ok"),
    ...end("END_TURN"),
  ],
  { want: { thinking: "short plan", signature: SIG, text: "ok" } }
);
addEdge(
  "a signature without reasoning text",
  [K.signature(SIG), K.text("ok"), ...end("END_TURN")],
  { want: { noThinking: true, text: "ok" } }
);
addEdge(
  "inline <thinking> text with thinkingExpected",
  [K.text("<thin"), K.text("king>Plan A</thi"), K.text("nking>\n\nHello"), ...end("END_TURN")],
  { thinkingExpected: true, want: { thinking: "Plan A", text: "\n\nHello" } }
);
addEdge(
  "inline <thinking> left open at the end",
  [K.text("<thinking>still thinking"), K.text(" about it"), ...end("END_TURN")],
  { thinkingExpected: true, want: { thinking: "still thinking about it" } }
);
addEdge(
  "a refusal after some text",
  [
    K.text("I started, "),
    ...refusalEnd("CYBER", "The selected model cannot continue this conversation."),
  ],
  {
    model: "claude-opus-5.5",
    want: {
      text: "I started, ",
      stopReason: "refusal",
      stopDetails: {
        type: "refusal",
        category: "cyber",
        explanation: "The selected model cannot continue this conversation.",
      },
    },
  }
);
addEdge(
  "a refusal with no content",
  refusalEnd("REASONING_EXTRACTION", "Please select a different model."),
  {
    model: "claude-opus-5.5",
    want: {
      stopReason: "refusal",
      stopDetails: {
        type: "refusal",
        category: "reasoning_extraction",
        explanation: "Please select a different model.",
      },
    },
  }
);
addEdge(
  "a stop sequence split across frames",
  [K.text("<block>no</bl"), K.text("ock> and more text"), ...end("END_TURN")],
  {
    limits: { stop: ["</block>"] },
    want: { text: "<block>no", stopReason: "stop_sequence", stopSequence: "</block>" },
  }
);
addEdge(
  "several stop sequences, the earliest wins",
  [K.text("one </x"), K.text("> two STOP three"), ...end("END_TURN")],
  {
    limits: { stop: ["STOP", "</x>"] },
    want: { text: "one ", stopReason: "stop_sequence", stopSequence: "</x>" },
  }
);
addEdge(
  "a held-back start of a stop sequence that is not one",
  [K.text("a < b and </bl"), K.text("ah, nothing"), ...end("END_TURN")],
  {
    limits: { stop: ["</block>"] },
    want: { text: "a < b and </blah, nothing", stopReason: "end_turn" },
  }
);
addEdge(
  "a max_tokens cut (the client's max_tokens)",
  [K.text("0123456789"), K.text("0123456789"), K.text("0123456789"), ...end("END_TURN")],
  { limits: { maxTokens: 5 }, want: { text: "0123456789012", stopReason: "max_tokens" } }
);
addEdge(
  "Kiro's own MAX_TOKENS stop reason",
  [K.text("a long answer that Kiro cut"), ...end("MAX_TOKENS")],
  { want: { text: "a long answer that Kiro cut", stopReason: "max_tokens" } }
);
{
  const id = kiroId("cutobject");
  addEdge(
    "a tool call sent as an object, then text cut by max_tokens",
    [
      K.tool(id, "Bash", { command: "ls" }),
      K.tool(id, "Bash", { command: "ls -la" }),
      K.stop(id, "Bash"),
      K.text("0123456789".repeat(3)),
      ...end("TOOL_USE"),
    ],
    { limits: { maxTokens: 4 }, want: { inputs: [{ command: "ls -la" }], text: "0123456789" } }
  );
}
{
  const id = kiroId("cutstring");
  addEdge(
    "a tool call, then text cut by a stop sequence",
    [K.tool(id, "Bash", '{"command":"ls"}', true), K.text("ok STOP more"), ...end("TOOL_USE")],
    { limits: { stop: ["STOP"] }, want: { inputs: [{ command: "ls" }], text: "ok " } }
  );
}
addEdge(
  "an EventStream exception after content",
  [
    K.reasoning("half a thought"),
    K.signature(SIG),
    K.text("Half an answer"),
    K.exception("ThrottlingException", "Too many requests, please wait before trying again."),
  ],
  { want: { text: "Half an answer", errorType: "rate_limit_error" } }
);
addEdge(
  "a model-capacity exception after content",
  [K.text("Partly"), K.exception("ThrottlingException", "busy", "INSUFFICIENT_MODEL_CAPACITY")],
  { want: { text: "Partly", errorType: "overloaded_error" } }
);
addEdge("a stream that ends without closing frames", [K.text("Half "), K.text("an answer")], {
  want: { text: "Half an answer", errorType: "api_error" },
});
addEdge(
  "an exception after Kiro's stop reason",
  [K.text("All done."), K.meta("END_TURN"), K.exception("InternalServerException", "late")],
  { want: { text: "All done.", stopReason: "end_turn" } }
);
{
  const id = kiroId("excobject");
  addEdge(
    "an exception after a complete tool call sent as an object",
    [
      K.text("Calling."),
      K.tool(id, "Bash", { command: "ls" }),
      K.tool(id, "Bash", { command: "ls -la" }),
      K.stop(id, "Bash"),
      K.exception("InternalServerException", "Encountered unexpectedly high load"),
    ],
    { want: { text: "Calling.", errorType: "api_error" } }
  );
}
{
  const id = kiroId("excread");
  addEdge(
    "an exception after a complete Read tool call",
    [
      K.tool(id, "Read", '{"file_path":"/repo/a.ts"}', true),
      K.exception("InternalServerException", "high load"),
    ],
    { want: { errorType: "api_error" } }
  );
}
{
  const id = kiroId("excheld");
  addEdge(
    "an exception after an unfinished tool call and text",
    [
      K.tool(id, "Bash", '{"command":"ls"}'),
      K.text("Waiting."),
      K.exception("InternalServerException", "high load"),
    ],
    { want: { errorType: "api_error" } }
  );
}
addEdge("usage: metricsEvent with cache counts", [
  K.text("counted"),
  K.metrics({ inputTokens: 1200, outputTokens: 40, cacheReadTokens: 1000, cacheCreationTokens: 9 }),
  ...end("END_TURN"),
]);
addEdge("usage: nested metricsEvent", [
  K.text("counted"),
  K.metrics({ metricsEvent: { inputTokens: 50, outputTokens: 5 } }),
  ...end("END_TURN"),
]);
addEdge("usage: metadataEvent.usage only", [
  K.text("counted"),
  K.meta("END_TURN", {
    usage: {
      inputTokens: 900,
      outputTokens: 20,
      cacheReadInputTokens: 512,
      cacheWriteInputTokens: 64,
    },
  }),
  K.metering(),
]);
addEdge("usage: nested metadataEvent usage", [
  K.text("counted"),
  frame("metadataEvent", { metadataEvent: { usage: { inputTokens: 300, outputTokens: 7 } } }),
  K.meta("END_TURN"),
]);
addEdge("usage: context share only", [K.text("counted"), K.context(2.5)]);
addEdge("usage: none at all (an output estimate)", [K.text("counted"), K.meta("END_TURN")]);
{
  // A client's own tool may be named proxy_...: its name must come back as the client sent it.
  const id = kiroId("proxyname");
  addEdge(
    "a tool whose name starts with proxy_",
    [K.tool(id, "proxy_status", '{"verbose":true}', true), ...end("TOOL_USE")],
    { want: { inputs: [{ verbose: true }], toolNames: ["proxy_status"] } }
  );
}
addEdge(
  "tool call ids that are not tooluse_ ids",
  [
    K.tool("c1", "Bash", '{"command":"a"}', true),
    K.tool("a.b-c", "Bash", '{"command":"b"}', true),
    K.tool("toolu_keep_me", "Bash", '{"command":"c"}', true),
    ...end("TOOL_USE"),
  ],
  { want: { inputs: [{ command: "a" }, { command: "b" }, { command: "c" }] } }
);
addEdge(
  "whitespace between the reasoning and the text",
  [K.reasoning("plan"), K.signature(SIG), K.text("\n\n"), K.text("Answer"), ...end("END_TURN")],
  { want: { thinking: "plan", signature: SIG, text: "\n\nAnswer" } }
);
addEdge(
  "codeEvent content is text",
  [K.text("Here: "), K.code("const x = 1;"), ...end("END_TURN")],
  { want: { text: "Here: const x = 1;" } }
);
{
  const id = kiroId("limitstool");
  addEdge(
    "client limits and a tool call",
    [K.text("calling"), K.tool(id, "Bash", '{"command":"ls"}', true), ...end("TOOL_USE")],
    {
      limits: { stop: ["never"], maxTokens: 64000 },
      want: { stopReason: "tool_use", text: "calling" },
    }
  );
}
{
  const a = kiroId("inter1");
  const b = kiroId("inter2");
  addEdge(
    "two tool calls with interleaved frames",
    [
      K.tool(a, "Bash"),
      K.tool(b, "Grep"),
      K.tool(a, "Bash", '{"command":"ls"}'),
      K.tool(b, "Grep", '{"pattern":"TODO"}'),
      K.stop(a, "Bash"),
      K.stop(b, "Grep"),
      ...end("TOOL_USE"),
    ],
    {
      want: {
        inputs: [{ command: "ls" }, { pattern: "TODO" }],
        json: ['{"command":"ls"}', '{"pattern":"TODO"}'],
      },
    }
  );
}
addEdge(
  "a toolUseEvent that carries an array of tool uses",
  [
    frame("toolUseEvent", [
      { toolUseId: kiroId("array1"), name: "A", input: '{"a":1}', stop: true },
      { toolUseId: kiroId("array2"), name: "B", input: '{"b":2}', stop: true },
    ]),
    ...end("TOOL_USE"),
  ],
  { want: { inputs: [{ a: 1 }, { b: 2 }] } }
);
{
  const id = kiroId("msgstop");
  addEdge(
    "object input flushed by messageStopEvent",
    [
      K.tool(id, "Bash", { command: "echo" }),
      K.tool(id, "Bash", { command: "echo hi" }),
      K.messageStop(),
      ...end("TOOL_USE"),
    ],
    { want: { inputs: [{ command: "echo hi" }], json: ['{"command":"echo hi"}'] } }
  );
}
{
  const id = kiroId("interleavedthinking");
  addEdge(
    "thinking, a tool call, thinking again, then text",
    [
      K.reasoning("first I look"),
      K.signature(`${SIG}1`),
      K.tool(id, "Bash", '{"command":"ls"}', true),
      K.reasoning("now I know"),
      K.signature(`${SIG}2`),
      K.text("Found it."),
      ...end("END_TURN"),
    ],
    { want: { thinking: "first I look", signature: `${SIG}1`, text: "Found it." } }
  );
}
{
  const id = kiroId("thinkafter");
  addEdge(
    "reasoning after an unfinished tool call",
    [
      K.tool(id, "Bash", '{"command":"ls"}'),
      K.reasoning("more thought"),
      K.text("ok"),
      ...end("TOOL_USE"),
    ],
    { want: { inputs: [{ command: "ls" }], text: "ok" } }
  );
}
addEdge(
  "a stop sequence inside the thinking does not count",
  [
    K.reasoning("the text </block> in thinking"),
    K.signature(SIG),
    K.text("<block>yes"),
    K.text("</block>"),
    ...end("END_TURN"),
  ],
  { limits: { stop: ["</block>"] }, want: { text: "<block>yes", stopSequence: "</block>" } }
);
addEdge("an answer of only whitespace", [K.text("\n\n"), K.text("  "), ...end("END_TURN")]);
addEdge("a long text answer in small frames", [
  ...Array.from({ length: 120 }, (_, i) => K.text(`line ${i + 1} with ünïcödé ✓\n`)),
  ...end("END_TURN", 3.1),
]);
{
  // The shared reader takes at most 1000 frames from one network read, and what is left of the
  // last read is not read at the end: such an answer fails as cut off, on both paths, as before
  // this path existed (the pull request names it). Both paths must at least agree.
  const lines = Array.from({ length: 1001 }, (_, i) => `${i % 10}`);
  // Kiro's text pieces are deltas, also one that repeats the start of the input so far.
  const rep = kiroId("repeatstart");
  addEdge(
    "a tool input piece that repeats the start of the input so far",
    [
      K.tool(rep, "Bash", '{"a":'),
      K.tool(rep, "Bash", '{"a":1}}'),
      K.stop(rep, "Bash"),
      ...end("TOOL_USE"),
    ],
    {
      want: { inputs: [{ a: { a: 1 } }], json: ['{"a":{"a":1}}'] },
      oldDiffers: "it took the piece for the whole input, so the client got invalid JSON",
    }
  );
  const late = kiroId("lateempty");
  addEdge(
    "an empty object after the tool input",
    [
      K.tool(late, "Bash", { command: "ls -la" }),
      K.tool(late, "Bash", {}),
      K.stop(late, "Bash"),
      ...end("TOOL_USE"),
    ],
    {
      want: { inputs: [{ command: "ls -la" }] },
      oldDiffers: "the empty object replaced the input, so the tool got {}",
    }
  );
  const cutTool = kiroId("kirocut");
  addEdge(
    "Kiro's MAX_TOKENS inside a tool call",
    [K.tool(cutTool, "Write", '{"file_path":"/a.txt","content":"hel'), ...end("MAX_TOKENS")],
    { want: { stopReason: "max_tokens" } }
  );
  const refusedTool = kiroId("refusedtool");
  addEdge(
    "a refusal after a finished tool call",
    [
      K.tool(refusedTool, "Bash", '{"command":"ls"}', true),
      ...refusalEnd("HARMFUL_CONTENT", "Blocked by the content filter."),
    ],
    {
      want: {
        inputs: [{ command: "ls" }],
        stopReason: "refusal",
        stopDetails: {
          type: "refusal",
          category: "harmful_content",
          explanation: "Blocked by the content filter.",
        },
      },
    }
  );
  addEdge("more than 1000 frames in one network read", [...lines.map(K.text), ...end("END_TURN")]);
}

// ---- the seeded random corpus ------------------------------------------------------------------

function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = prng(424242);
const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
const pick = <T,>(items: readonly T[]): T => items[Math.floor(rand() * items.length)];
const chance = (p: number) => rand() < p;

const CORPUS_SIZE = 320;
const MODELS = ["claude-sonnet-5", "claude-opus-5.5", "claude-sonnet-4.5", "deepseek-3.2"];
// Words with spaces, quotes, backslashes, braces, the start of a stop sequence and characters
// outside ASCII (an emoji is two UTF-16 halves, which a cut can split).
const WORDS = [
  ..."The file is ready and the tests pass Grüße naïve 日本語 😀 🎉 < end. { } 50%".split(" "),
  ...["x < y", "a & b", '"quoted"', "back\\slash", "tab\there", "line\nbreak"],
  ...["</bl", "ock>", "STOP"],
];
const STOPS = ["STOP", "</block>", "\n\nHuman:", "END"];
const TOOL_NAMES = "Bash Read Edit Grep Glob get_weather TodoWrite ListFiles".split(" ");
// Integer-like keys ("2", "10") come first in JSON.stringify, whatever their order in Kiro's
// object.
const KEYS = [
  ..."command description file_path pattern old_string new_string path limit".split(" "),
  ..."options items n 2 10 größe".split(" "),
];
const STRINGS = [
  ...["ls -la", "/home/user/notes.txt", "naïve café", "emoji 😀 here", "日本語テキスト", "", "x"],
  ...["a longer value with words", "tab\tand\nnewline", 'say "hi"', "back\\slash"],
];
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const randId = (n: number) => Array.from({ length: n }, () => pick([...ALNUM])).join("");

// Cuts at random code-unit positions, so an emoji can be split into its two halves.
function piecesOf(text: string, most = 6): string[] {
  if (text.length <= 1) return [text];
  const cuts = new Set<number>();
  const n = Math.min(text.length - 1, int(0, most - 1));
  while (cuts.size < n) cuts.add(int(1, text.length - 1));
  const at = [0, ...[...cuts].sort((x, y) => x - y), text.length];
  return at.slice(1).map((e, i) => text.slice(at[i], e));
}
const sentence = () =>
  Array.from({ length: int(1, 9) }, () => pick(WORDS)).join(pick([" ", " ", "", "\n"]));

function randomValue(depth: number): unknown {
  const r = rand();
  if (depth < 2 && r < 0.12) return randomObject(depth + 1);
  if (depth < 2 && r < 0.22) return Array.from({ length: int(0, 3) }, () => randomValue(depth + 1));
  if (r < 0.32) return int(-50, 5000);
  if (r < 0.37) return chance(0.5);
  if (r < 0.39) return null;
  return pick(STRINGS) + (chance(0.3) ? ` ${pick(STRINGS)}` : "");
}
function randomObject(depth = 0): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = int(1, 4); i > 0; i--) out[pick(KEYS)] = randomValue(depth);
  return out;
}
// A version of `value` that grows into it: strings cut, arrays and objects with fewer members,
// the last one partly there (numbers, booleans and null come whole).
function grown(value: unknown, share: number): unknown {
  if (typeof value === "string") return value.slice(0, Math.floor(value.length * share));
  if (Array.isArray(value)) {
    const at = share * value.length;
    const k = Math.floor(at);
    const items = value.slice(0, k);
    if (k < value.length) items.push(grown(value[k], at - k));
    return items;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value);
    const at = share * entries.length;
    const k = Math.floor(at);
    const out: Record<string, unknown> = Object.fromEntries(entries.slice(0, k));
    if (k < entries.length) out[entries[k][0]] = grown(entries[k][1], at - k);
    return out;
  }
  return value;
}

// `json`: the exact text of a tool input Kiro sent in text pieces.
type Part = { frames: Uint8Array[]; tool: boolean; json?: string };
function textPart(limits: Limits | undefined): Part {
  let text = sentence();
  if (limits?.stop && chance(0.5)) text += pick(limits.stop) + sentence();
  if (chance(0.05)) text = `${PLACEHOLDER}${text}`;
  if (chance(0.04))
    text += `<invoke name="${pick(TOOL_NAMES)}"><parameter name="path">/a</parameter></invoke>`;
  else if (chance(0.03)) text += `<invoke name="Bash"><parameter name="command">ls`;
  const frames = piecesOf(text).map((p) => (chance(0.05) ? K.code(p) : K.text(p)));
  if (chance(0.1)) frames.splice(int(0, frames.length), 0, K.text(pick([" ", "\n\n", "  \n"])));
  return { frames, tool: false };
}
function toolPart(): Part {
  const id = pick([`tooluse_${randId(22)}`, `toolu_bdrk_${randId(10)}`, `call${randId(4)}`]);
  const name = pick(TOOL_NAMES);
  const value = randomObject();
  const json = JSON.stringify(value);
  const form = pick(["string", "string", "string", "object", "object", "none", "prefix"]);
  const frames: Uint8Array[] = [];
  if (chance(0.3)) frames.push(K.tool(id, name));
  if (form === "string") for (const p of piecesOf(json, 8)) frames.push(K.tool(id, name, p));
  if (form === "object") {
    const shares = Array.from({ length: int(0, 4) }, () => rand()).sort((x, y) => x - y);
    for (const share of shares) frames.push(K.tool(id, name, grown(value, share)));
    frames.push(K.tool(id, name, value));
  }
  if (form === "prefix")
    frames.push(K.tool(id, name, json.slice(0, int(1, json.length - 1))), K.tool(id, name, value));
  if (frames.length === 0) frames.push(K.tool(id, name));
  // Mostly closed by a stop frame (an object's last frame can carry `input: ""` or " "), now
  // and then left without one.
  const last = pick(["stop", "stop", "stop", "empty", "space", "none"]);
  if (last === "stop" || (last !== "none" && form !== "object")) frames.push(K.stop(id, name));
  else if (last !== "none") frames.push(K.tool(id, name, last === "empty" ? "" : " ", true));
  return { frames, tool: true, ...(form === "string" ? { json } : {}) };
}

function corpusAnswer(n: number): Fixture {
  const model = pick(MODELS);
  const thinkingExpected = chance(0.2);
  const limits: Limits | undefined = chance(0.15)
    ? { stop: [pick(STOPS)], ...(chance(0.3) ? { maxTokens: int(5, 80) } : {}) }
    : chance(0.1)
      ? { maxTokens: int(3, 60) }
      : undefined;
  const r = rand();
  let ending =
    r < 0.68
      ? "normal"
      : r < 0.74
        ? "refusal"
        : r < 0.78
          ? "max"
          : r < 0.87
            ? "exception"
            : r < 0.94
              ? "cutoff"
              : "closed";
  const frames: Uint8Array[] = [];
  if (chance(0.4)) {
    for (const p of piecesOf(sentence(), 5)) {
      const form = rand();
      frames.push(form < 0.6 ? K.reasoning(p) : K.reasoningText(p, form > 0.8));
    }
    if (chance(0.85)) frames.push(K.signature(`SIG${randId(40)}`));
    if (chance(0.1)) frames.push(K.redacted(randId(30)));
  } else if (thinkingExpected && chance(0.6)) {
    const inline = `<thinking>${sentence()}</thinking>${pick(["", "\n\n", " "])}${sentence()}`;
    for (const p of piecesOf(inline, 7)) frames.push(K.text(p));
  }
  const parts: Part[] = [];
  const count = chance(0.03) ? 0 : int(1, 4);
  for (let i = 0; i < count; i++) parts.push(chance(0.62) ? textPart(limits) : toolPart());
  for (const part of parts) frames.push(...part.frames);
  // Kiro's answer always has a frame: one that has none never reaches this writer (the executor
  // makes it an HTTP error first).
  if (frames.length === 0 && ending === "cutoff") ending = "normal";
  const hasTools = parts.some((p) => p.tool);
  const closing: Uint8Array[] = [];
  if (ending === "normal") {
    if (chance(0.25))
      closing.push(
        K.metrics({
          inputTokens: int(1, 90000),
          outputTokens: int(0, 900),
          ...(chance(0.4) ? { cacheReadTokens: int(1, 5000) } : {}),
        })
      );
    if (chance(0.3)) closing.push(K.messageStop());
    const usage = {
      inputTokens: int(1, 9000),
      outputTokens: int(1, 300),
      cacheReadInputTokens: int(0, 900),
    };
    closing.push(K.meta(hasTools ? "TOOL_USE" : "END_TURN", chance(0.15) ? { usage } : {}));
    if (chance(0.85)) closing.push(K.context(int(1, 3000) / 100));
    if (chance(0.8)) closing.push(K.metering());
  } else if (ending === "refusal") {
    const category = pick(["CYBER", "REASONING_EXTRACTION", "HARMFUL_CONTENT"]);
    closing.push(...refusalEnd(category, "Please select a different model."));
  } else if (ending === "max") {
    closing.push(...end("MAX_TOKENS", int(1, 900) / 100));
  } else if (ending === "exception") {
    const type = pick(["InternalServerException", "ThrottlingException", "ValidationException"]);
    closing.push(
      chance(0.2)
        ? K.exception("ThrottlingException", "busy", "INSUFFICIENT_MODEL_CAPACITY")
        : K.exception(type, "Encountered unexpectedly high load")
    );
  } else if (ending === "closed") {
    closing.push(K.context(int(1, 900) / 100));
  }
  const chunks = Array.from({ length: 40 }, () => {
    const s = rand();
    return s < 0.7 ? int(1, 40) : s < 0.95 ? int(41, 300) : int(301, 3000);
  });
  const tools = hasTools
    ? TOOL_NAMES.map((name) => ({ name, input_schema: { type: "object" } }))
    : undefined;
  return {
    name: `corpus answer ${n}`,
    group: "corpus",
    bytes: concat([...frames, ...closing]),
    model,
    thinkingExpected,
    limits,
    chunks,
    kiroJson: parts.flatMap((p) => (p.json ? [p.json] : [])),
    request: claudeRequest(model, `corpus answer ${n}: ${sentence()}`, limits, {
      ...(tools ? { tools } : {}),
    }),
  };
}
const corpus = Array.from({ length: CORPUS_SIZE }, (_, n) => corpusAnswer(n + 1));

// ---- running every fixture ---------------------------------------------------------------------

type Result = {
  fx: Fixture;
  direct: PathRun;
  old: PathRun;
  newEvents: Json[];
  oldEvents: Json[];
  newViolations: string[];
  oldViolations: string[];
  newOutcome: Outcome;
  oldOutcome: Outcome;
  differences: string[];
  usageDetail: string; // "" when message_delta's usage is the same on both paths
  nonStream: string; // "" when the non-stream Message is as it must be
  wants: string[]; // what the client got that the fixture says it must not
};

// What only the stream pipeline adds, so the non-stream Message is compared without it:
// - the message id (here non-stream and stream are one executor answer, but it is not compared);
// - parsed_output, which the SDK's reader adds to every Message;
// - the input-token estimate of message_start (kiroToClaudeResponse) does not reach the Message:
//   message_delta's input count replaces it in the SDK's reader, so nothing is left out for it;
// - usage the pipeline estimated: stream.ts writes an estimate, marked `estimated`, into a
//   message_delta whose usage is all zero;
// - the pipeline's empty-answer rule: an answer with no content block that is not a refusal
//   reaches a stream client as an error ("Claude returned an empty response"), so its
//   non-stream Message is compared with the SDK's Message of the executor's own events.
async function nonStreamProblem(r: Result): Promise<string> {
  const parsed = parseNonStreamingSSEPayload(r.direct.executorSse, "kiro", r.fx.model);
  if (eventsOf(r.direct.executorSse).some((e) => e.type === "error")) {
    return parsed?.format === "claude"
      ? `a failed answer is a claude Message: ${short(parsed.body?.content, 80)}`
      : "";
  }
  if (parsed?.format !== "claude") return `format ${short(parsed?.format)}, not claude`;
  const reference =
    r.newOutcome.kind === "error"
      ? await sdkOutcome(r.direct.executorSse, r.fx.model)
      : r.newOutcome;
  if (reference.kind !== "message") return `the stream's outcome is ${short(reference.error)}`;
  const estimated = messageDeltaOf(r.newEvents)?.usage?.estimated === true;
  const strip = (m: Json) => {
    const out = { ...m };
    delete out.id;
    delete out.parsed_output;
    if (estimated) delete out.usage;
    // A tool call max_tokens cut has no whole input: the SDK reads what it can of the cut JSON,
    // the non-stream Message has {} (as the old path's had).
    const last = Array.isArray(out.content) ? out.content.at(-1) : null;
    if (out.stop_reason === "max_tokens" && last?.type === "tool_use")
      out.content = [...out.content.slice(0, -1), { ...last, input: {} }];
    return out;
  };
  const found = differences(strip(parsed.body), strip(reference.message));
  return found
    .join("; ")
    .replace(/: new /g, ": non-stream ")
    .replace(/, old /g, ", stream ");
}

function wantProblems(r: Result): string[] {
  const want = r.fx.want;
  if (!want) return [];
  const out: string[] = [];
  const o = r.newOutcome;
  const m = o.kind === "message" ? o.message : null;
  const seen = m || (o.kind === "error" ? o.partial : null);
  if (want.errorType !== undefined && (o.kind !== "error" || o.error.type !== want.errorType))
    out.push(`outcome ${short(o.kind === "error" ? o.error : m?.stop_reason)}`);
  if (want.errorType === undefined && !m) out.push(`error ${short(o.kind === "error" && o.error)}`);
  if (want.text !== undefined && textOf(seen) !== want.text)
    out.push(`text ${short(textOf(seen))}`);
  if (want.stopReason !== undefined && m?.stop_reason !== want.stopReason)
    out.push(`stop_reason ${short(m?.stop_reason)}`);
  if (want.stopSequence !== undefined && m?.stop_sequence !== want.stopSequence)
    out.push(`stop_sequence ${short(m?.stop_sequence)}`);
  if (want.stopDetails !== undefined && !same(m?.stop_details, want.stopDetails))
    out.push(`stop_details ${short(m?.stop_details)}`);
  const thinking = (m?.content || []).filter((b: Json) => b.type === "thinking");
  if (want.noThinking && thinking.length) out.push(`a thinking block ${short(thinking[0], 70)}`);
  if (want.thinking !== undefined && thinking[0]?.thinking !== want.thinking)
    out.push(`thinking ${short(thinking[0]?.thinking)}`);
  if (want.signature !== undefined && thinking[0]?.signature !== want.signature)
    out.push(`signature ${short(thinking[0]?.signature, 30)}`);
  const tools = (m?.content || []).filter((b: Json) => b.type === "tool_use");
  const inputs = tools.map((b: Json) => b.input);
  if (want.inputs !== undefined && !same(inputs, want.inputs)) out.push(`inputs ${short(inputs)}`);
  const toolNames = tools.map((b: Json) => b.name);
  if (want.toolNames !== undefined && !same(toolNames, want.toolNames))
    out.push(`tool names ${short(toolNames)}`);
  return out;
}

async function evaluate(fx: Fixture): Promise<Result> {
  const direct = await runPath(fx, true);
  const old = await runPath(fx, false);
  const newEvents = eventsOf(direct.clientSse);
  const oldEvents = eventsOf(old.clientSse);
  const newOutcome = await sdkOutcome(direct.clientSse, fx.model);
  const oldOutcome = await sdkOutcome(old.clientSse, fx.model);
  // Normalization 6: up to the first tool call the direct writer had not finished.
  const unfinished = toolBlocksOf(newEvents).find((b) => !b.done);
  const cutAfter = unfinished ? unfinished.index : -1;
  const a = normalize(newOutcome, false, cutAfter);
  let b = normalize(oldOutcome, true, cutAfter);
  const limited = !!(fx.limits?.maxTokens || fx.limits?.stop?.length);
  // 9b. The input the old path lost at a cut (rule 9) can leave it only Kiro's closing
  //     whitespace, which the SDK cannot read: the old answer fails where the direct one is
  //     whole. Taken over only when every old tool input is such a lost one, and the rest of
  //     the content is the same.
  if (
    limited &&
    oldOutcome.kind === "error" &&
    /JSON/.test(String(oldOutcome.error?.message)) &&
    newOutcome.kind === "message"
  ) {
    const newTools = toolBlocksOf(newEvents);
    const lostOnly = toolBlocksOf(oldEvents).every((t) => {
      const json = t.pieces.join("");
      const mine = newTools.find((n) => n.id === claudeToolUseId(String(t.id)));
      return json.trim() === "" || json === "{}" || !!mine?.pieces.join("").startsWith(json);
    });
    const rest = (m: Json) =>
      JSON.stringify((m?.content || []).filter((x: Json) => x?.type !== "tool_use"));
    if (lostOnly && rest(a.message) === rest(b.partial)) b = { message: a.message };
  }
  // 9c. A text piece that repeats the start of the input so far: the old path took it for the
  //     whole input (appendToolCallArgumentDelta) and the SDK cannot read what it made; the
  //     direct writer appends it, giving exactly the text Kiro sent (kiroJson).
  if (
    fx.kiroJson?.length &&
    oldOutcome.kind === "error" &&
    /JSON/.test(String(oldOutcome.error?.message)) &&
    newOutcome.kind === "message"
  ) {
    const newTools = toolBlocksOf(newEvents);
    const parsed = (text: string | undefined) => {
      try {
        return JSON.parse(text ?? "");
      } catch {
        return undefined;
      }
    };
    const explained = toolBlocksOf(oldEvents).every((t) => {
      const mine = newTools.find((n) => n.id === claudeToolUseId(String(t.id)))?.pieces.join("");
      const theirs = t.pieces.join("");
      return (
        mine === theirs ||
        (mine !== undefined && parsed(mine) !== undefined && same(parsed(mine), parsed(theirs))) ||
        (!!mine && !!fx.kiroJson?.includes(mine))
      );
    });
    // The SDK stopped at the unreadable input: the old content is a start of the direct one.
    const rest = (m: Json) =>
      (m?.content || [])
        .filter((x: Json) => x?.type !== "tool_use")
        .map((x: Json) => JSON.stringify(x));
    const mineRest = rest(a.message);
    const oldRest = rest(b.partial);
    if (explained && oldRest.every((x: string, i: number) => x === mineRest[i]))
      b = { message: a.message };
  }
  reconcile(a, b, {
    limited,
    maxTokens: !!fx.limits?.maxTokens,
    kiroStops: [...new TextDecoder().decode(fx.bytes).matchAll(/"stopReason":"([A-Z_]+)"/g)].map(
      (m) => m[1]
    ),
    newTools: toolBlocksOf(newEvents),
    oldTools: toolBlocksOf(oldEvents),
  });
  const newUsage = messageDeltaOf(newEvents)?.usage;
  const oldUsage = messageDeltaOf(oldEvents)?.usage;
  const result: Result = {
    fx,
    direct,
    old,
    newEvents,
    oldEvents,
    newViolations: validate(direct.clientSse, fx.model),
    oldViolations: validate(old.clientSse, fx.model),
    newOutcome,
    oldOutcome,
    differences: differences(a, b),
    usageDetail: same(newUsage, oldUsage) ? "" : `new ${short(newUsage)}, old ${short(oldUsage)}`,
    nonStream: "",
    wants: [],
  };
  result.nonStream = await nonStreamProblem(result);
  result.wants = wantProblems(result);
  return result;
}

await initTranslators();
// The fake Kiro's SLOW answer takes about 16 seconds: the other answers run meanwhile.
const mockRun = mockFixtures();
const edgeResults: Result[] = [];
for (const fx of edge) edgeResults.push(await evaluate(fx));
const corpusResults: Result[] = [];
for (const fx of corpus) corpusResults.push(await evaluate(fx));
const mock = await mockRun;
const mockResults: Result[] = [];
for (const fx of mock.fixtures) mockResults.push(await evaluate(fx));
const all = [...mockResults, ...edgeResults, ...corpusResults];
const failedAnswers = all.filter((r) =>
  eventsOf(r.direct.executorSse).some((e) => e.type === "error")
);

// ---- per fixture -------------------------------------------------------------------------------

check(
  `the fake Kiro (tests/smoke/mock-kiro.mjs) answered all ${MOCK_ASKS.length} requests`,
  !mock.problem && mock.fixtures.length === MOCK_ASKS.length,
  mock.problem
);

// One line per named answer: what it got, or each rule it breaks.
for (const r of [...mockResults, ...edgeResults]) {
  const label = `${r.fx.group} ${r.fx.name}`;
  if (r.fx.oldDiffers) {
    // A known fault of the old path: it must still be there for the note to stay true.
    check(
      `${label}: the old path differs, as known (${r.fx.oldDiffers})`,
      r.differences.length > 0,
      r.differences.join("; ") || "the old path now gives the same Message"
    );
  }
  const broken: Array<[string, string]> = [];
  if (r.newViolations.length)
    broken.push(["the direct stream breaks the Messages rules", r.newViolations.join("; ")]);
  if (r.differences.length && !r.fx.oldDiffers)
    broken.push(["the SDK builds a different Message on the two paths", r.differences.join("; ")]);
  // A failed answer's non-stream result is checked once for all of them, further below.
  if (r.nonStream && !failedAnswers.includes(r))
    broken.push(["the non-stream Message is not the stream's", r.nonStream]);
  if (r.usageDetail)
    broken.push(["message_delta usage differs from the old path's", r.usageDetail]);
  if (r.wants.length) broken.push(["the client does not get what Kiro sent", r.wants.join("; ")]);
  if (broken.length) {
    check(
      `${label}: ${broken.map(([what]) => what).join("; ")}`,
      false,
      broken.map(([, detail]) => detail).join(" | ")
    );
    continue;
  }
  const o = r.newOutcome;
  if (o.kind === "error") {
    check(
      `${label}: valid stream ending in an error, the same error on both paths (${o.error.type})`,
      true
    );
    continue;
  }
  const blocks = o.message.content.length;
  const got = `${o.message.stop_reason}, ${blocks} block${blocks === 1 ? "" : "s"}`;
  check(`${label}: valid stream, same Message on both paths, non-stream equal (${got})`, true);
}

// The corpus in one line per rule, and on failure one line per kind of problem (its numbers and
// values left out of the kind).
function reportCorpus(rule: string, broken: string, problemOf: (r: Result) => string) {
  const kinds = new Map<string, Result[]>();
  for (const r of corpusResults) {
    const problem = problemOf(r);
    if (!problem) continue;
    const kind = problem
      .split(/[:(]/)[0]
      .replace(/\.input\..*$/, ".input")
      .replace(/\d+/g, "N");
    kinds.set(kind, [...(kinds.get(kind) || []), r]);
  }
  if (!kinds.size)
    check(`corpus (${corpusResults.length} answers in random byte chunks): ${rule}`, true);
  for (const [kind, rs] of kinds) {
    const list = rs.map((r) => r.fx.name.replace("corpus answer ", "#")).join(" ");
    check(
      `corpus: ${broken}: ${kind} (${rs.length} answer${rs.length === 1 ? "" : "s"})`,
      false,
      `${list.slice(0, 80)}; first: ${problemOf(rs[0]).slice(0, 160)}`
    );
  }
}
reportCorpus(
  "the direct stream follows the Messages rules",
  "the direct stream breaks the Messages rules",
  (r) => r.newViolations.join("; ")
);
reportCorpus(
  "the SDK builds the same Message on both paths",
  "the SDK builds a different Message on the two paths",
  (r) => r.differences.join("; ")
);
reportCorpus(
  "the non-stream Message is the stream's",
  "the non-stream Message is not the stream's",
  (r) => (failedAnswers.includes(r) ? "" : r.nonStream)
);
reportCorpus(
  "message_delta usage is the old path's",
  "message_delta usage differs from the old path's",
  (r) => r.usageDetail
);

// ---- the Claude Code requirements --------------------------------------------------------------

const byName = (name: string) => all.find((r) => r.fx.name === name);
const messageOf = (r: Result | undefined): Json =>
  r?.newOutcome.kind === "message" ? r.newOutcome.message : null;
const names = (rs: Array<Result | undefined>) => rs.map((r) => r?.fx.name).join(", ");

{
  const bad = all.filter((r) => {
    const start = r.newEvents.find((e) => e.type === "message_start")?.message;
    return !start || !/^msg_[A-Za-z0-9]{24}$/.test(start.id) || start.model !== r.fx.model;
  });
  check(
    "message_start has a msg_ id of 24 letters and digits and the requested model " +
      `(${all.length} answers)`,
    bad.length === 0,
    names(bad.slice(0, 3))
  );
}
{
  // Kiro's signature closes its reasoning: thinking_delta pieces first, the signature last, and
  // no thinking block at all without reasoning text.
  const problems: string[] = [];
  const signed = all.filter((r) =>
    readFrames(r.fx.bytes).some(
      (f) => f.type === "reasoningContentEvent" && typeof f.payload?.signature === "string"
    )
  );
  for (const r of signed) {
    const visible = readFrames(r.fx.bytes).some((f) => {
      const text = reasoningTextOf(f.payload);
      return (
        f.type === "reasoningContentEvent" &&
        typeof text === "string" &&
        text.trim() !== PLACEHOLDER
      );
    });
    const blocks = thinkingBlocksOf(r.newEvents);
    if (!visible && blocks.length)
      problems.push(`${r.fx.name}: a thinking block without reasoning text`);
    for (const b of blocks) {
      const at = b.deltas.indexOf("signature_delta");
      if (at === -1) continue;
      if (!b.deltas.slice(0, at).includes("thinking_delta"))
        problems.push(`${r.fx.name}: block ${b.index} has a signature before any reasoning text`);
      if (b.deltas.slice(at).some((t) => t !== "signature_delta"))
        problems.push(`${r.fx.name}: block ${b.index} has reasoning text after its signature`);
    }
  }
  const mockThinking = byName("THINKING turn 1");
  const kiroSignature = readFrames(mockThinking?.fx.bytes || new Uint8Array())
    .map((f) => f.payload?.signature)
    .find((s) => typeof s === "string");
  const block = messageOf(mockThinking)?.content?.find((c: Json) => c.type === "thinking");
  if (!kiroSignature || block?.signature !== kiroSignature || !block?.thinking)
    problems.push(`THINKING turn 1: ${short(block, 80)}`);
  check(
    "thinking: thinking_delta, then signature_delta with Kiro's signature, only after reasoning " +
      `text (${signed.length} signed answers)`,
    problems.length === 0,
    problems.slice(0, 3).join("; ")
  );
}
{
  // The old path passes Kiro's id on: the direct writer's id must be that id as toolu_.
  const asToolu = (id: string) =>
    id.startsWith("toolu_")
      ? id
      : `toolu_${id.replace(/^tooluse_/, "").replace(/[^A-Za-z0-9_-]/g, "_")}`;
  const problems: string[] = [];
  let count = 0;
  for (const r of all) {
    const ids = toolBlocksOf(r.newEvents)
      .map((b) => b.id)
      .filter((id) => !/^toolu_xml_/.test(id));
    const fromKiro = toolBlocksOf(r.oldEvents)
      .map((b) => b.id)
      .filter((id) => !/^toolu_xml_/.test(id))
      .map(asToolu);
    count += ids.length;
    for (const id of ids)
      if (!/^toolu_[A-Za-z0-9_-]+$/.test(id)) problems.push(`${r.fx.name}: ${id}`);
    const compared = r.newOutcome.kind === "message" ? fromKiro : fromKiro.slice(0, ids.length);
    if (!same(ids, compared)) problems.push(`${r.fx.name}: ${short(ids)} for ${short(fromKiro)}`);
  }
  check(
    `tool_use ids start with toolu_ and keep Kiro's id (${count} tool calls)`,
    problems.length === 0 && count > 0,
    problems.slice(0, 3).join("; ")
  );
}
{
  const problems: string[] = [];
  let blocks = 0;
  let growing = 0;
  for (const r of all) {
    if (r.newOutcome.kind !== "message") continue;
    const final = r.newOutcome.message.content.filter((c: Json) => c.type === "tool_use");
    const cutLast = r.newOutcome.message.stop_reason === "max_tokens";
    const tools = toolBlocksOf(r.newEvents);
    tools.forEach((t, i) => {
      blocks++;
      const joined = t.pieces.join("");
      const wantJson = r.fx.want?.json?.[i];
      let parsed: unknown;
      try {
        parsed = t.pieces.length ? JSON.parse(joined) : t.startInput;
      } catch {
        // The tool call max_tokens cut (see the validator).
        if (cutLast && i === tools.length - 1) return;
        problems.push(`${r.fx.name}: block ${t.index} pieces are not JSON ${short(joined, 60)}`);
        return;
      }
      if (!same(parsed, final[i]?.input))
        problems.push(`${r.fx.name}: block ${t.index} pieces make ${short(joined, 60)}`);
      // A true delta never restates the text before it (a writer that resends a snapshot does).
      // (Unless the fixture names the exact JSON: Kiro's own deltas can repeat the start.)
      for (let k = 1; k < t.pieces.length; k++)
        if (
          (!t.pieces[k] || t.pieces[k].startsWith(t.pieces.slice(0, k).join(""))) &&
          joined !== wantJson &&
          !r.fx.kiroJson?.includes(joined)
        )
          problems.push(`${r.fx.name}: block ${t.index} piece ${k} repeats the text before it`);
      if (wantJson !== undefined && joined !== wantJson)
        problems.push(`${r.fx.name}: block ${t.index} pieces ${short(joined, 60)}`);
      if (r.fx.want?.growing) {
        growing++;
        if (t.pieces.length < 2)
          problems.push(`${r.fx.name}: a growing object came in ${t.pieces.length} piece(s)`);
      }
    });
  }
  check(
    "input_json_delta pieces are true deltas that add up to exactly the final input JSON, also " +
      `for growing objects (${blocks} tool blocks, ${growing} growing)`,
    problems.length === 0 && growing > 0,
    problems.slice(0, 3).join("; ")
  );
}
{
  const several = [
    "PARALLEL",
    "several tool calls in one answer",
    "two tool calls with interleaved frames",
  ].map(byName);
  const problems = several.flatMap((r) => {
    const m = messageOf(r);
    const tools = (m?.content || []).filter((c: Json) => c.type === "tool_use");
    const ids = new Set(tools.map((c: Json) => c.id));
    const ok = tools.length >= 2 && ids.size === tools.length && m.stop_reason === "tool_use";
    return ok ? [] : [`${r?.fx.name}: ${short(tools, 80)}`];
  });
  check(
    "several tool calls in one answer: a complete tool_use block each, stop_reason tool_use " +
      `(${names(several)})`,
    problems.length === 0,
    problems.join("; ")
  );
}
function stopReasonCheck(label: string, fixtures: string[], test: (m: Json, r: Result) => boolean) {
  const problems = fixtures.flatMap((name) => {
    const r = byName(name);
    const m = messageOf(r);
    if (r && m && !r.wants.length && test(m, r)) return [];
    const got = m
      ? { stop_reason: m.stop_reason, stop_sequence: m.stop_sequence, stop_details: m.stop_details }
      : r?.newOutcome;
    return [`${name}: ${short(got, 120)}`];
  });
  check(`${label} (${fixtures.join(", ")})`, problems.length === 0, problems.join("; "));
}
stopReasonCheck(
  "stop_reason end_turn with stop_details null",
  ["PLAIN", "<invoke> written as text (unclosed)"],
  (m) => m.stop_reason === "end_turn" && m.stop_details === null && m.stop_sequence === null
);
stopReasonCheck(
  "stop_reason tool_use",
  ["TOOL", "tool input as string fragments", "client limits and a tool call"],
  (m) => m.stop_reason === "tool_use" && m.stop_sequence === null
);
stopReasonCheck(
  "stop_reason max_tokens, the text cut at about 2.5 characters a token",
  [
    "numbers 1 to 300 with max_tokens 50",
    "MAXTOK",
    "a max_tokens cut (the client's max_tokens)",
    "Kiro's own MAX_TOKENS stop reason",
  ],
  (m, r) =>
    m.stop_reason === "max_tokens" &&
    m.stop_sequence === null &&
    (!r.fx.limits?.maxTokens || textOf(m).length === Math.ceil(r.fx.limits.maxTokens * 2.5))
);
stopReasonCheck(
  "stop_reason stop_sequence with the stop_sequence value",
  [
    "STOPHERE with stop sequences",
    "a stop sequence split across frames",
    "several stop sequences, the earliest wins",
  ],
  (m) => m.stop_reason === "stop_sequence" && typeof m.stop_sequence === "string"
);
stopReasonCheck(
  "stop_reason refusal with Anthropic's stop_details",
  [
    "REFUSAL",
    "a refusal after some text",
    "a refusal with no content",
    "THINK-REFUSE with the thinking directive",
  ],
  (m) => m.stop_reason === "refusal" && m.stop_details?.type === "refusal"
);
{
  const fixtures = [
    "MIDSTREAM-EXCEPTION",
    "CUTOFF",
    "an EventStream exception after content",
    "a model-capacity exception after content",
    "a stream that ends without closing frames",
  ];
  const problems = fixtures.flatMap((name) => {
    const r = byName(name);
    if (!r) return [`${name}: missing`];
    const types = r.newEvents.map((e) => e.type);
    const errorAt = types.indexOf("error");
    const ok =
      errorAt > 0 &&
      types.slice(0, errorAt).includes("content_block_delta") &&
      !types.includes("message_delta") &&
      types.slice(errorAt + 1).every((t) => t === "message_stop") &&
      !r.wants.length;
    return ok ? [] : [`${name}: ${types.join(",").slice(0, 120)} ${r.wants.join("; ")}`];
  });
  check(
    "an error after content is event: error with no stop_reason, the content before it kept " +
      `(${fixtures.join(", ")})`,
    problems.length === 0,
    problems.join("; ")
  );
}
{
  const bad = all.filter((r) => r.usageDetail);
  const counted = all.filter((r) => messageDeltaOf(r.newEvents)?.usage).length;
  check(
    `the usage numbers in message_delta are the old path's (${counted} answers with usage)`,
    bad.length === 0,
    bad
      .slice(0, 3)
      .map((r) => `${r.fx.name}: ${r.usageDetail}`)
      .join("; ")
  );
}
{
  const bad = failedAnswers.filter((r) => r.nonStream);
  check(
    "parseNonStreamingSSEPayload never makes a failed answer a Message of format claude " +
      `(${failedAnswers.length} failed answers)`,
    bad.length === 0,
    bad.length
      ? `${bad.length} are, as ${names(bad.slice(0, 3))}: ${bad[0].nonStream.slice(0, 120)}`
      : ""
  );
}
check("no unhandled promise rejection", unhandled.length === 0, unhandled.slice(0, 2).join("; "));
check("no request left 127.0.0.1", offHost.length === 0, [...new Set(offHost)].join(", "));

const newViolations = all.reduce((n, r) => n + r.newViolations.length, 0);
// A long tool input in small pieces (a Write of a large file): the writer's work per piece must
// not grow with the input already sent. Before, 200 KB in 10-character pieces took about 13 s.
{
  const content = "line of a long file\n".repeat(10_000);
  const json = JSON.stringify({ file_path: "/repo/big.txt", content });
  const id = kiroId("bigwrite");
  const pieces = json.match(/[\s\S]{1,10}/g) as string[];
  const fx: Fixture = {
    name: "a 200 KB tool input in 10-character pieces",
    group: "edge",
    bytes: concat([
      ...pieces.map((p) => K.tool(id, "Write", p)),
      K.stop(id, "Write"),
      ...end("TOOL_USE"),
    ]),
    model: EDGE_MODEL,
    // Network-sized reads (the reader takes at most 1000 frames from one).
    chunks: [16384],
    request: claudeRequest(EDGE_MODEL, "write a big file"),
  };
  // Timed against the old path on the same machine, so a slow runner does not matter.
  let started = Date.now();
  await runPath(fx, false);
  const oldMs = Date.now() - started;
  started = Date.now();
  const run = await runPath(fx, true);
  const ms = Date.now() - started;
  const block = toolBlocksOf(eventsOf(run.clientSse))[0];
  check(
    "a 200 KB tool input in 10-character pieces streams about as fast as on the old path and adds up to the input",
    ms < 3 * oldMs + 1000 &&
      block?.pieces.join("") === json &&
      block.pieces.length === pieces.length,
    `${ms} ms (old path ${oldMs} ms), ${block?.pieces.length ?? 0} pieces of ${pieces.length}`
  );
}

const oldViolations = all.reduce((n, r) => n + r.oldViolations.length, 0);
const oldKinds = new Map<string, number>();
for (const r of all)
  for (const v of r.oldViolations) {
    const kind = v
      .split(/[:("]/)[0]
      .replace(/\d+(,\d+)*/g, "N")
      .trim();
    oldKinds.set(kind, (oldKinds.get(kind) || 0) + 1);
  }
const byCount = [...oldKinds.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
write(
  `\nsummary: ${all.length} answers compared (${mockResults.length} from the fake Kiro, ` +
    `${edgeResults.length} edge cases, ${corpusResults.length} corpus answers); validator ` +
    `violations: new ${newViolations} (in ${all.filter((r) => r.newViolations.length).length} ` +
    `answers), old ${oldViolations} (in ${all.filter((r) => r.oldViolations.length).length} ` +
    `answers, informational)`
);
write(`old path violations by kind: ${byCount.map(([k, n]) => `${k} x${n}`).join("; ")}`);
write(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
