/**
 * Reading a Kiro answer (AWS EventStream frames from generateAssistantResponse) once, for every
 * client format. This holds the Kiro rules: frame parsing, thinking (reasoning frames and the
 * inline `<thinking>` split), signatures only after reasoning text, tool-input assembly, the
 * client's stop sequences and max_tokens (`_clientLimits`, applied to the visible text only),
 * Kiro's stop reasons and refusals, usage, and whether the answer finished (kiroAnswerClosed).
 * A writer turns what it reads into the client's events: OpenAI chunks (openaiAnswer.ts) or
 * Anthropic Messages events (translator/response/kiro-to-claude.ts).
 */
import { ByteQueue, parseEventFrame } from "./eventstream.ts";
import {
  splitInlineThinking,
  flushPendingThinking,
  type KiroThinkingState,
} from "../kiroThinking.ts";
import { estimateOutputTokens } from "../../utils/usageTracking.ts";
import { claudeCharsPerToken } from "../../config/claudeTokens.ts";
import { getModelContextLimit } from "../../../src/lib/modelCapabilities.ts";

type JsonRecord = Record<string, unknown>;

export type UsageSummary = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
};

export type KiroStreamState = {
  endDetected: boolean;
  finishEmitted: boolean;
  startEmitted: boolean;
  stopSeen: boolean;
  hasToolCalls: boolean;
  toolCallIndex: number;
  seenToolIds: Map<string, number>;
  toolArgsEmitted: Map<string, string>;
  toolArgsBuffered: Map<string, { toolIndex: number; canonical: string }>;
  totalContentLength?: number;
  contextUsagePercentage?: number;
  // The model's context window: contextUsagePercentage is a share of it.
  contextWindowTokens?: number;
  hasContextUsage?: boolean;
  hasMeteringEvent?: boolean;
  usage?: UsageSummary;
  // Counts from `metadataEvent.usage`. What the real service puts there has not been seen yet,
  // so they stay apart and are used only when neither metricsEvent nor the context-usage
  // estimate gave a prompt count (kiroUsageFromMetadata).
  metadataUsage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
  };
  hasReasoningContent?: boolean;
  reasoningChunkCount?: number;
  // Kiro's own stop reason from `metadataEvent` (END_TURN, MAX_TOKENS, CONTENT_FILTERED, ...).
  stopReason?: string;
  // Anthropic `stop_details` of a refusal (category, explanation), sent with the finish.
  refusalDetails?: JsonRecord;
  // Frame types seen and an EventStream exception, for the "ended without a stop reason" log.
  frameCounts?: Record<string, number>;
  exception?: string;
  // The client's stop sequence that ended the answer (applied here: Kiro has none).
  stopSequence?: string;
  // Inline-thinking splitter state (populated only when thinkingExpected=true).
  thinking?: KiroThinkingState;
};

/** An error inside a Kiro answer, as the client should see it. */
export type KiroStreamError = { status: number; type: string; code: string; message: string };

export const KIRO_CAPACITY_REASON = "INSUFFICIENT_MODEL_CAPACITY";

export function isKiroCapacityReason(reason: unknown): boolean {
  return typeof reason === "string" && reason.toUpperCase() === KIRO_CAPACITY_REASON;
}

/**
 * A Kiro EventStream exception (`:message-type` exception / error) as the error the client gets,
 * by the AWS exception type (CodeWhisperer streaming: ThrottlingException, ValidationException,
 * AccessDeniedException, InternalServerException, ...).
 */
export function kiroStreamErrorOf(
  exceptionType: string,
  message: string,
  reason: unknown = ""
): KiroStreamError {
  const t = exceptionType.toLowerCase();
  const text = (message || "").trim() || `Kiro stopped the answer (${exceptionType || "error"})`;
  // The model has no room right now (Kiro sends it as a ThrottlingException): an overload of the
  // model, not a limit of the account, so it must not cool the account down.
  if (isKiroCapacityReason(reason)) {
    return { status: 529, type: "overloaded_error", code: KIRO_CAPACITY_REASON, message: text };
  }
  if (t.includes("throttl") || t.includes("quota")) {
    return { status: 429, type: "rate_limit_error", code: exceptionType, message: text };
  }
  if (t.includes("validation")) {
    return { status: 400, type: "invalid_request_error", code: exceptionType, message: text };
  }
  if (t.includes("accessdenied")) {
    return { status: 403, type: "permission_error", code: exceptionType, message: text };
  }
  return {
    status: 500,
    type: "api_error",
    code: exceptionType || "kiro_stream_error",
    message: text,
  };
}

/** Every complete Kiro answer ends with these (all 16 models, text and tool calls, 2026-11-10). */
export function kiroAnswerClosed(state: KiroStreamState): boolean {
  return !!(state.stopReason || state.hasContextUsage || state.hasMeteringEvent || state.stopSeen);
}

/** A Kiro answer that stopped before its end: Claude Code and other clients retry an error. */
export const KIRO_INCOMPLETE_ANSWER: KiroStreamError = {
  status: 502,
  type: "api_error",
  code: "kiro_stream_incomplete",
  message: "Kiro ended the answer before it was complete. Please retry.",
};

export const KIRO_DEFAULT_CONTEXT_WINDOW = 200000;

/** The client's `stop` / `max_tokens`, stashed by the request builder as `_clientLimits`. */
export type KiroClientLimits = { stop?: string[]; maxTokens?: number };

export function readKiroClientLimits(body: unknown): KiroClientLimits | null {
  const raw = (body as JsonRecord | null | undefined)?._clientLimits as JsonRecord | undefined;
  if (!raw || typeof raw !== "object") return null;
  const stop = Array.isArray(raw.stop)
    ? raw.stop.filter((x): x is string => typeof x === "string" && x.length > 0)
    : [];
  const maxTokens = typeof raw.maxTokens === "number" && raw.maxTokens > 0 ? raw.maxTokens : 0;
  if (!stop.length && !maxTokens) return null;
  return { ...(stop.length ? { stop } : {}), ...(maxTokens ? { maxTokens } : {}) };
}

/**
 * Kiro ends every answer with a `metadataEvent` carrying its stop reason. A model refusal is
 * `{"stopReason":"CONTENT_FILTERED","stopDetails":{"refusal":{"category":"CYBER"|
 * "REASONING_EXTRACTION"|...,"explanation":"The selected model cannot continue this
 * conversation. Please select a different model, ..."}}}` with no content frames at all
 * (seen live 2026-11-10 on Claude Opus 5.5 / Sonnet 5.5 / Opus 5).
 */
export function readKiroStopMetadata(payload: unknown): {
  stopReason: string;
  refused: boolean;
  category: string;
  explanation: string;
} | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as JsonRecord;
  const stopReason = typeof p.stopReason === "string" ? p.stopReason.toUpperCase() : "";
  const details = p.stopDetails as JsonRecord | undefined;
  const refusal =
    details && typeof details === "object"
      ? (details.refusal as JsonRecord | undefined)
      : undefined;
  if (!stopReason && !refusal) return null;
  const category = refusal && typeof refusal.category === "string" ? refusal.category : "";
  const explanation = refusal && typeof refusal.explanation === "string" ? refusal.explanation : "";
  return {
    stopReason: stopReason || "CONTENT_FILTERED",
    refused: !!refusal || stopReason === "CONTENT_FILTERED",
    category,
    explanation,
  };
}

/**
 * Anthropic's `stop_details` for a refusal: `{type: "refusal", category, explanation}` with the
 * category in lower case ("cyber", "reasoning_extraction", ...) or null when there is none.
 */
export function kiroRefusalStopDetails(category: string, explanation: string): JsonRecord {
  return {
    type: "refusal",
    category: category ? category.toLowerCase() : null,
    explanation: explanation || null,
  };
}

/** Kiro stop reason → OpenAI finish_reason ("content_filter" becomes Claude's "refusal"). */
export function kiroFinishReason(stopReason: string | undefined): string {
  switch (stopReason) {
    case "CONTENT_FILTERED":
    case "GUARDRAIL_INTERVENED":
      return "content_filter";
    case "MAX_TOKENS":
    case "MAX_OUTPUT_TOKENS":
    case "LENGTH":
      return "length";
    default:
      return "stop";
  }
}

/** The finish reason of an answer: tool calls first, else Kiro's stop reason. */
export function kiroAnswerFinishReason(state: KiroStreamState): string {
  return state.hasToolCalls ? "tool_calls" : kiroFinishReason(state.stopReason);
}

export const KIRO_CONTENT_EVENTS = new Set([
  "assistantResponseEvent",
  "reasoningContentEvent",
  "toolUseEvent",
  "codeEvent",
]);

export function ensureKiroUsage(state: KiroStreamState, model = "") {
  const metricsOutput = state.usage?.completion_tokens || 0;
  fillKiroUsage(state, model);
  if (state.usage && state.usage.prompt_tokens > 0) return;
  const fromMetadata = kiroUsageFromMetadata(state, metricsOutput);
  if (fromMetadata) state.usage = fromMetadata;
}

/**
 * The usage from `metadataEvent.usage`, for an answer where neither a metricsEvent nor the
 * context-usage estimate gave a prompt count (before, that answer reported zero or nothing). Its
 * cache counts are attached only here, so numbers of two sources are never mixed in one usage. An
 * output count from a metricsEvent stays; else the frame's own, else the estimate from the length.
 */
function kiroUsageFromMetadata(state: KiroStreamState, metricsOutput: number): UsageSummary | null {
  const meta = state.metadataUsage;
  if (!meta || meta.inputTokens <= 0) return null;
  const completion =
    metricsOutput > 0
      ? metricsOutput
      : meta.outputTokens > 0
        ? meta.outputTokens
        : state.usage?.completion_tokens || 0;
  return {
    prompt_tokens: meta.inputTokens,
    completion_tokens: completion,
    total_tokens: meta.inputTokens + completion,
    ...(meta.cacheReadTokens > 0 && { cache_read_input_tokens: meta.cacheReadTokens }),
    ...(meta.cacheCreationTokens > 0 && {
      cache_creation_input_tokens: meta.cacheCreationTokens,
    }),
  };
}

function fillKiroUsage(state: KiroStreamState, model: string) {
  // Output estimate covers text, reasoning, code and tool calls (names + final args). Claude's
  // tokenizer makes about 2.5 characters a token (5.x), not 3.5 (config/claudeTokens.ts).
  const charsPerToken = claudeCharsPerToken(model);
  const contentLength = state.totalContentLength || 0;
  const estimatedOutputTokens =
    charsPerToken && contentLength > 0
      ? Math.max(1, Math.ceil(contentLength / charsPerToken))
      : estimateOutputTokens(contentLength);

  if (state.usage) {
    // Keep real metricsEvent counts; only backfill a missing output count.
    if (!state.usage.completion_tokens && estimatedOutputTokens > 0) {
      state.usage.completion_tokens = estimatedOutputTokens;
      state.usage.total_tokens = (state.usage.prompt_tokens || 0) + estimatedOutputTokens;
    }
    return;
  }

  // Kiro reports how full the model's window is, not a token count. Use the model's own
  // window (1M for Claude Opus/Sonnet 5.x): a fixed 200k reported a fifth of the real input,
  // so agents such as Claude Code never compacted in time. The share already includes this
  // answer, hidden thinking too (measured 2026-11-10: +1500 for a 3,460-character answer; a
  // 4000-token thinking budget filled exactly), so the input is that total minus the output.
  const windowTokens = state.contextWindowTokens || KIRO_DEFAULT_CONTEXT_WINDOW;
  const contextTokens =
    state.contextUsagePercentage && state.contextUsagePercentage > 0
      ? Math.floor((state.contextUsagePercentage * windowTokens) / 100)
      : 0;
  const estimatedInputTokens =
    contextTokens > 0 ? Math.max(0, contextTokens - estimatedOutputTokens) : 0;

  if (estimatedInputTokens <= 0 && estimatedOutputTokens <= 0) return;

  state.usage = {
    prompt_tokens: estimatedInputTokens,
    completion_tokens: estimatedOutputTokens,
    total_tokens: contextTokens > 0 ? contextTokens : estimatedOutputTokens,
  };
}

/** Where a writer puts the bytes of the client's stream. */
export type KiroAnswerSink = { enqueue: (chunk: Uint8Array) => void };

/**
 * What the reader hands a writer, in the order the answer arrives. A writer reads the reader's
 * state for counts and the finish (stop reason, stop sequence, refusal, usage).
 */
export interface KiroAnswerWriter {
  /** The first frame arrived. */
  start(): void;
  /** Reasoning text. `tail` marks the last piece of an inline `<thinking>` split. */
  reasoning(text: string, tail: boolean): void;
  /** The signature that closes the reasoning block (only after reasoning text). */
  signature(signature: string): void;
  /** Kiro's encrypted reasoning. */
  redacted(data: string): void;
  /** Visible answer text (after the client's stop sequences and max_tokens). */
  text(text: string): void;
  /** A new tool call (`index` counts from 0 in order of appearance). */
  toolStart(index: number, id: string, name: string): void;
  /** A piece of tool input that Kiro sent as text: the pieces concatenate. */
  toolArgs(index: number, id: string, fragment: string): void;
  /** Tool input that Kiro sent as a whole object that grows: its JSON so far. */
  toolSnapshot(index: number, id: string, json: string): void;
  /** Kiro marked the tool call complete. */
  toolStop(index: number, id: string): void;
  /** The whole input of a tool call sent as an object, at Kiro's message stop or the end. */
  toolFlush(index: number, id: string, json: string): void;
  /** A tool call that got no input at all: its input is `{}`. */
  toolEmpty(index: number, id: string): void;
  /** The answer finished. */
  finish(): void;
  /** The answer failed after it started; no finish follows. */
  error(error: KiroStreamError): void;
}

export type KiroAnswerWriterFactory = (
  sink: KiroAnswerSink,
  state: KiroStreamState,
  model: string
) => KiroAnswerWriter;

/**
 * The client's stream for a Kiro answer: `response` (Kiro's EventStream) read with Kiro's rules,
 * written by the writer `createWriter` makes.
 *
 * @param response        Upstream raw fetch response (binary EventStream).
 * @param model           Logical model id (named in the answer).
 * @param opts.thinkingExpected  When true, scan inbound `assistantResponseEvent.content` for
 *   inline `<thinking>…</thinking>` blocks and split them into reasoning. Required for Claude on
 *   Kiro when `<thinking_mode>enabled</thinking_mode>` is in the prompt, because Kiro streams
 *   reasoning inline rather than as separate `reasoningContentEvent` frames.
 * @param opts.limits     The client's stop sequences and max_tokens (Kiro applies neither).
 */
export function kiroAnswerStream(
  response: Response,
  model: string,
  opts: { thinkingExpected?: boolean; limits?: KiroClientLimits | null },
  createWriter: KiroAnswerWriterFactory
): ReadableStream<Uint8Array> {
  const thinkingExpected = !!opts.thinkingExpected;
  // The client's stop sequences and max_tokens, applied to the visible text (Kiro applies
  // neither).
  const stopList = (opts.limits?.stop || []).filter((x) => typeof x === "string" && x.length > 0);
  // Characters per token: about 2.5 on Claude 5.x (config/claudeTokens.ts), 4 otherwise.
  const maxChars =
    opts.limits?.maxTokens && opts.limits.maxTokens > 0
      ? Math.ceil(opts.limits.maxTokens * (claudeCharsPerToken(model) || 4))
      : 0;
  const gated = stopList.length > 0 || maxChars > 0;
  let heldText = "";
  let emittedChars = 0;
  let cut = false;
  let cutAt = 0;
  const buffer = new ByteQueue();
  const state: KiroStreamState = {
    endDetected: false,
    finishEmitted: false,
    startEmitted: false,
    stopSeen: false,
    hasToolCalls: false,
    toolCallIndex: 0,
    seenToolIds: new Map(),
    toolArgsEmitted: new Map(),
    toolArgsBuffered: new Map(),
    hasReasoningContent: false,
    reasoningChunkCount: 0,
    thinking: thinkingExpected ? { thinkingMode: false, pendingTag: "" } : undefined,
    contextWindowTokens: getModelContextLimit("kiro", model) || KIRO_DEFAULT_CONTEXT_WINDOW,
  };
  let writer: KiroAnswerWriter | null = null;
  const out = (): KiroAnswerWriter => writer as KiroAnswerWriter;

  const emitText = (text: string) => {
    if (!text) return;
    out().text(text);
  };
  // Visible text goes through here. With limits it stops at the first stop sequence (holding
  // back a tail that may be the start of one) or at the max_tokens estimate.
  const writeText = (text: string, final = false) => {
    if (!gated) {
      emitText(text);
      return;
    }
    if (cut) return;
    const buf = heldText + text;
    heldText = "";
    let stopIdx = -1;
    let stopSeq = "";
    for (const seq of stopList) {
      const i = buf.indexOf(seq);
      if (i !== -1 && (stopIdx === -1 || i < stopIdx)) {
        stopIdx = i;
        stopSeq = seq;
      }
    }
    let piece = stopIdx !== -1 ? buf.slice(0, stopIdx) : buf;
    if (stopIdx === -1 && !final) {
      let hold = 0;
      for (const seq of stopList) {
        for (let k = Math.min(seq.length - 1, buf.length); k > hold; k--) {
          if (buf.endsWith(seq.slice(0, k))) {
            hold = k;
            break;
          }
        }
      }
      if (hold > 0) {
        heldText = buf.slice(buf.length - hold);
        piece = buf.slice(0, buf.length - hold);
      }
    }
    let hitMax = false;
    if (maxChars > 0 && emittedChars + piece.length > maxChars) {
      piece = piece.slice(0, Math.max(0, maxChars - emittedChars));
      hitMax = true;
    }
    if (piece) {
      emittedChars += piece.length;
      state.totalContentLength = (state.totalContentLength || 0) + piece.length;
      emitText(piece);
    }
    if (hitMax) state.stopReason = "MAX_TOKENS";
    else if (stopIdx !== -1) state.stopSequence = stopSeq;
    if (hitMax || stopIdx !== -1) {
      cut = true;
      cutAt = Date.now();
      heldText = "";
    }
  };
  // Reasoning (native frames and the inline split) is counted once per piece written.
  const writeReasoning = (text: string) => {
    out().reasoning(text, false);
    state.reasoningChunkCount = (state.reasoningChunkCount ?? 0) + 1;
  };
  /**
   * Flush buffered tool arguments at finish boundaries.
   *
   * Kiro/CodeWhisperer streams toolUseEvent.input as PARTIAL OBJECTS that grow over time
   * (e.g. {command:"cat /home"} then {command:"cat /home/user"}). Each one replaces the last
   * (the final object is the source of truth) and its JSON is handed on here, once. String-form
   * payloads are already concatenable deltas and are handed on as they come.
   */
  const flushBufferedToolArgs = () => {
    if (!state.toolArgsBuffered || state.toolArgsBuffered.size === 0) return;
    for (const [toolCallId, info] of state.toolArgsBuffered) {
      const alreadyEmitted = state.toolArgsEmitted.get(toolCallId) || "";
      if (info.canonical && info.canonical !== alreadyEmitted) {
        out().toolFlush(info.toolIndex, toolCallId, info.canonical);
        state.toolArgsEmitted.set(toolCallId, info.canonical);
        // Count the final tool arguments once for the output-token estimate.
        state.totalContentLength = (state.totalContentLength || 0) + info.canonical.length;
      }
    }
    state.toolArgsBuffered.clear();
  };
  /**
   * Give tool calls that received no input a parseable `{}` at the end of the answer. Kiro sends
   * no input for a tool without parameters (or one whose optional parameters were all left out).
   * Only at the end: earlier, a late argument fragment could still follow.
   */
  const flushEmptyToolCallArgs = () => {
    if (!state.seenToolIds || state.seenToolIds.size === 0) return;
    for (const [toolCallId, toolIndex] of state.seenToolIds) {
      const emitted = state.toolArgsEmitted.get(toolCallId) || "";
      if (emitted.trim() !== "") continue;
      out().toolEmpty(toolIndex, toolCallId);
      state.toolArgsEmitted.set(toolCallId, emitted + "{}");
    }
  };
  // After a cut the rest of Kiro's answer is not needed: finish now and stop reading it.
  const finishEarly = (controller: TransformStreamDefaultController<Uint8Array>) => {
    if (!state.finishEmitted) {
      state.finishEmitted = true;
      ensureKiroUsage(state, model);
      out().finish();
    }
    controller.terminate();
  };

  const transformStream = new TransformStream<Uint8Array, Uint8Array>(
    {
      start(controller) {
        writer = createWriter(controller, state, model);
      },

      async transform(chunk, controller) {
        if (state.finishEmitted) return;
        buffer.push(chunk);

        // Parse events from buffer
        let iterations = 0;
        const maxIterations = 1000;
        while (buffer.length >= 16 && iterations < maxIterations) {
          iterations++;
          const totalLength = buffer.peekUint32BE(0);

          if (!totalLength || totalLength < 16 || totalLength > buffer.length) break;

          const eventData = buffer.read(totalLength);
          if (!eventData) break;

          const event = parseEventFrame(eventData);
          if (!event) continue;

          // Start the answer on the FIRST successfully-parsed AWS EventStream frame.
          // CodeWhisperer sends framing/metadata events before the first content token, and on
          // large/agentic contexts the gap before that first `assistantResponseEvent` can be
          // many seconds. The stream-readiness gate (ensureStreamReadiness) holds the ENTIRE
          // response from the client until it observes a useful SSE frame, so without an early
          // frame the client sees a frozen connection for that whole window, then a burst. The
          // first frame of the client's format (an OpenAI role-only chunk, an Anthropic
          // message_start) satisfies the gate and hands the stream off immediately. The
          // downstream idle timeout still guards genuine post-start stalls.
          if (!state.startEmitted) {
            state.startEmitted = true;
            out().start();
          }

          const eventType = event.headers[":event-type"] || "";

          // Every normal Kiro answer ends with metadataEvent + contextUsageEvent +
          // meteringEvent (40+ real answers, 2026-11-10). Count what arrives, and keep an
          // EventStream exception (`:message-type` exception/error), so an answer that ends
          // without a stop reason can be explained in the log.
          {
            const messageType = event.headers[":message-type"] || "";
            const key =
              messageType === "exception" || messageType === "error"
                ? `${messageType}:${event.headers[":exception-type"] || event.headers[":error-code"] || "-"}`
                : eventType || "-";
            state.frameCounts = state.frameCounts || {};
            state.frameCounts[key] = (state.frameCounts[key] || 0) + 1;
            if (messageType === "exception" || messageType === "error") {
              const p = event.payload as JsonRecord | undefined;
              const text =
                typeof p?.message === "string" ? p.message : event.headers[":error-message"] || "";
              state.exception = `${key} ${String(text).slice(0, 200)}`.trim();
              // An exception before Kiro's stop reason ends an unfinished answer: send it to
              // the client as an error (Claude Code retries one) instead of a normal finish
              // with a cut-off answer, and stop reading.
              if (!state.stopReason && !cut && !state.finishEmitted) {
                const exceptionType =
                  event.headers[":exception-type"] || event.headers[":error-code"] || "";
                console.warn(
                  `[Kiro] ${model} answer stopped by ${state.exception}: frames ${JSON.stringify(state.frameCounts)}; sent to the client as an error`
                );
                state.finishEmitted = true;
                out().error(kiroStreamErrorOf(exceptionType, text, p?.reason));
                controller.terminate();
                return;
              }
            }
          }

          // Track total content length for token estimation
          if (!state.totalContentLength) state.totalContentLength = 0;
          if (!state.contextUsagePercentage) state.contextUsagePercentage = 0;

          // After a stop sequence / max_tokens cut only the closing usage frames matter;
          // they normally follow at once. Do not wait long for a model that keeps writing.
          if (cut && KIRO_CONTENT_EVENTS.has(eventType)) {
            if (Date.now() - cutAt > 2500) {
              finishEarly(controller);
              return;
            }
            continue;
          }

          // Native reasoning frames. Verified against the live CodeWhisperer
          // stream (2026-07): with adaptive thinking enabled (via
          // additionalModelRequestFields), Kiro streams reasoning as a dedicated
          // `reasoningContentEvent` frame carrying `{ text, signature }` — NOT
          // inline `<thinking>` tags and NOT `assistantResponseEvent`. Some
          // models/variants instead use a `reasoningText` object or a flat
          // `{ text }` (cf. javargasm/pi-kiro `src/event-parser.ts`).
          {
            const rp = event.payload as Record<string, unknown> | undefined;
            const rt = rp?.reasoningText;
            if (eventType === "reasoningContentEvent" || rt !== undefined) {
              let nativeReasoning = "";
              if (rt && typeof rt === "object") {
                const rto = rt as { text?: unknown; Text?: unknown };
                nativeReasoning =
                  typeof rto.text === "string"
                    ? rto.text
                    : typeof rto.Text === "string"
                      ? rto.Text
                      : "";
              } else if (typeof rt === "string") {
                nativeReasoning = rt;
              } else if (typeof rp?.text === "string") {
                nativeReasoning = rp.text as string;
              }
              if (nativeReasoning) {
                state.hasReasoningContent = true;
                state.totalContentLength += nativeReasoning.length;
                writeReasoning(nativeReasoning);
              }
              // The reasoning block ends with one `{signature}` frame (measured 2026-11-10:
              // 740-1408 characters). It is passed on so a Claude client gets `signature_delta`
              // and can send the block back; Kiro checks it then (a changed one gets 400
              // THINKING_SIGNATURE_INVALID). Only after reasoning text: with thinking switched
              // off (display "omitted") the client gets no thinking block.
              const signature =
                typeof rp?.signature === "string"
                  ? rp.signature
                  : rt && typeof rt === "object" && typeof (rt as JsonRecord).signature === "string"
                    ? ((rt as JsonRecord).signature as string)
                    : "";
              if (signature && (state.reasoningChunkCount ?? 0) > 0) {
                state.hasReasoningContent = true;
                out().signature(signature);
              }
              // Encrypted reasoning (`{redactedContent}`, the SDK's ReasoningContentEvent
              // shape): passed on so a Claude client gets a `redacted_thinking` block and sends
              // it back; Kiro reads it from `reasoningContent.redactedContent` in the history.
              const redacted =
                typeof rp?.redactedContent === "string" ? (rp.redactedContent as string) : "";
              if (redacted) {
                state.hasReasoningContent = true;
                out().redacted(redacted);
              }
              // Consume the reasoning frame (incl. signature-only) so it never
              // falls through to the content handlers below.
              continue;
            }
          }

          // Handle assistantResponseEvent
          if (eventType === "assistantResponseEvent") {
            const content = typeof event.payload?.content === "string" ? event.payload.content : "";
            if (!content) {
              continue;
            }
            // Raw length before the inline <thinking> split, so text and reasoning count once.
            // With client limits the text is counted as it is written (writeText).
            if (!gated) state.totalContentLength += content.length;

            if (thinkingExpected && state.thinking) {
              // Claude on Kiro emits reasoning inline as `<thinking>…</thinking>`
              // when `<thinking_mode>enabled</thinking_mode>` is in the prompt.
              // Split it into reasoning so every client sees the same shape it would get
              // from a native reasoning model.
              splitInlineThinking(
                state.thinking,
                content,
                (text) => writeText(text),
                (reasoning) => {
                  if (!reasoning) return;
                  if (gated)
                    state.totalContentLength = (state.totalContentLength || 0) + reasoning.length;
                  state.hasReasoningContent = true;
                  writeReasoning(reasoning);
                }
              );
            } else {
              writeText(content);
            }
          }

          // Handle codeEvent
          if (eventType === "codeEvent" && event.payload?.content) {
            if (!gated) state.totalContentLength += String(event.payload.content).length;
            writeText(String(event.payload.content));
          }

          // Handle toolUseEvent
          if (eventType === "toolUseEvent" && event.payload) {
            state.hasToolCalls = true;
            const toolUse = event.payload;
            const toolUses = Array.isArray(toolUse) ? toolUse : [toolUse];

            for (const singleToolUse of toolUses) {
              const toolCallId = singleToolUse.toolUseId || `call_${Date.now()}`;
              const toolName = singleToolUse.name || "";
              const toolInput = singleToolUse.input;

              let toolIndex;
              const isNewTool = !state.seenToolIds.has(toolCallId);

              if (isNewTool) {
                toolIndex = state.toolCallIndex++;
                state.seenToolIds.set(toolCallId, toolIndex);
                state.totalContentLength += String(toolName).length;
                out().toolStart(toolIndex, toolCallId, toolName);
              } else {
                toolIndex = state.seenToolIds.get(toolCallId);
              }

              if (toolInput !== undefined) {
                if (typeof toolInput === "string") {
                  // String-form payloads are already concatenable incremental deltas —
                  // hand them on immediately and track what was sent.
                  state.totalContentLength += toolInput.length;
                  state.toolArgsEmitted.set(
                    toolCallId,
                    (state.toolArgsEmitted.get(toolCallId) || "") + toolInput
                  );
                  out().toolArgs(toolIndex, toolCallId, toolInput);
                } else if (typeof toolInput === "object" && toolInput !== null) {
                  // Object-form payloads are PARTIAL OBJECTS that grow over time: the latest
                  // one replaces the last (see flushBufferedToolArgs).
                  const canonical = JSON.stringify(toolInput);
                  state.toolArgsBuffered.set(toolCallId, { toolIndex, canonical });
                  out().toolSnapshot(toolIndex, toolCallId, canonical);
                }
              }
              if (singleToolUse.stop === true) out().toolStop(toolIndex, toolCallId);
            }
          }

          // Kiro's stop reason (END_TURN, MAX_TOKENS, CONTENT_FILTERED + refusal details).
          if (eventType === "metadataEvent") {
            const meta = readKiroStopMetadata(event.payload);
            // After our own cut (stop sequence / max_tokens) that cut is the stop reason.
            if (meta && !cut) {
              state.stopReason = meta.stopReason;
              if (meta.refused) {
                state.refusalDetails = kiroRefusalStopDetails(meta.category, meta.explanation);
              }
            }
          }

          // Handle messageStopEvent
          if (eventType === "messageStopEvent") {
            flushBufferedToolArgs();
            state.stopSeen = true;
          }

          // Handle contextUsageEvent to extract contextUsagePercentage
          if (eventType === "contextUsageEvent") {
            const contextUsage =
              typeof event.payload?.contextUsagePercentage === "number"
                ? event.payload.contextUsagePercentage
                : 0;
            if (contextUsage <= 0) {
              continue;
            }
            state.contextUsagePercentage = contextUsage;
            // Mark that we received context usage event
            state.hasContextUsage = true;
            if (cut) {
              finishEarly(controller);
              return;
            }
          }

          // Handle meteringEvent - mark that we received it
          if (eventType === "meteringEvent") {
            state.hasMeteringEvent = true;
          }

          // Handle metricsEvent for token usage
          if (eventType === "metricsEvent") {
            // Extract usage data from metricsEvent payload
            const metrics = event.payload?.metricsEvent || event.payload;
            if (metrics && typeof metrics === "object") {
              const inputTokens =
                typeof (metrics as JsonRecord).inputTokens === "number"
                  ? ((metrics as JsonRecord).inputTokens as number)
                  : 0;
              const outputTokens =
                typeof (metrics as JsonRecord).outputTokens === "number"
                  ? ((metrics as JsonRecord).outputTokens as number)
                  : 0;

              const cacheReadTokens =
                typeof (metrics as JsonRecord).cacheReadTokens === "number"
                  ? ((metrics as JsonRecord).cacheReadTokens as number)
                  : 0;

              const cacheCreationTokens =
                typeof (metrics as JsonRecord).cacheCreationTokens === "number"
                  ? ((metrics as JsonRecord).cacheCreationTokens as number)
                  : 0;

              if (inputTokens > 0 || outputTokens > 0) {
                state.usage = {
                  prompt_tokens: inputTokens,
                  completion_tokens: outputTokens,
                  total_tokens: inputTokens + outputTokens,
                  ...(cacheReadTokens > 0 && { cache_read_input_tokens: cacheReadTokens }),
                  ...(cacheCreationTokens > 0 && {
                    cache_creation_input_tokens: cacheCreationTokens,
                  }),
                };
              }
            }
          }

          // `metadataEvent.usage` (cache counts named cacheReadInputTokens /
          // cacheWriteInputTokens): kept apart, used only as a fallback at the end.
          if (eventType === "metadataEvent") {
            const p = event.payload as JsonRecord | undefined;
            const u = (p?.usage || (p?.metadataEvent as JsonRecord | undefined)?.usage) as
              JsonRecord | undefined;
            if (u && typeof u === "object") {
              const firstNumber = (...values: unknown[]) =>
                (values.find((v) => typeof v === "number" && v > 0) as number | undefined) || 0;
              state.metadataUsage = {
                inputTokens: firstNumber(u.inputTokens, u.prompt_tokens),
                outputTokens: firstNumber(u.outputTokens, u.completion_tokens),
                cacheReadTokens: firstNumber(
                  u.cacheReadInputTokens,
                  u.cacheReadTokens,
                  u.cache_read_input_tokens
                ),
                cacheCreationTokens: firstNumber(
                  u.cacheWriteInputTokens,
                  u.cacheCreationTokens,
                  u.cache_creation_input_tokens
                ),
              };
            }
          }
        }

        if (iterations >= maxIterations) {
          console.warn("[Kiro] Max iterations reached in event parsing");
        }
      },

      flush() {
        // Flush any buffered tool arguments (partial-object payloads) before finishing —
        // idempotent against toolArgsEmitted if messageStopEvent already flushed them.
        flushBufferedToolArgs();
        // A tool call that never received input still has no arguments; give it "{}".
        flushEmptyToolCallArgs();

        // Drain any pending inline-thinking tag fragment so we don't drop
        // trailing characters when the stream ends mid-tag (e.g. `<thi`).
        if (thinkingExpected && state.thinking) {
          flushPendingThinking(
            state.thinking,
            (text) => writeText(text),
            (reasoning) => {
              if (!reasoning) return;
              out().reasoning(reasoning, true);
            }
          );
        }

        // Text held back as a possible start of a stop sequence that never completed.
        if (gated && !cut) writeText("", true);

        // Already finished early (stop sequence / max_tokens): nothing more to send.
        if (state.finishEmitted) return;

        // No stop reason and none of Kiro's closing frames: the answer was cut off (seen on
        // long Opus 5.5 answers, 6 in 7,800 on 2026-11-10). A normal finish would hand the
        // client half an answer as complete (Claude Code then ends its turn); an error makes
        // it retry.
        if (!cut && !kiroAnswerClosed(state)) {
          console.warn(
            `[Kiro] ${model} answer ended without a stop reason: frames ${JSON.stringify(state.frameCounts || {})}` +
              `, reasoning ${state.reasoningChunkCount || 0} chunks, tool calls ${state.hasToolCalls ? "yes" : "no"}` +
              (state.exception ? `, exception ${state.exception}` : "") +
              "; sent to the client as an error"
          );
          state.finishEmitted = true;
          out().error(KIRO_INCOMPLETE_ANSWER);
          return;
        }

        if (!state.stopReason) {
          console.warn(
            `[Kiro] ${model} answer ended without a stop reason: frames ${JSON.stringify(state.frameCounts || {})}` +
              `, reasoning ${state.reasoningChunkCount || 0} chunks, tool calls ${state.hasToolCalls ? "yes" : "no"}` +
              (state.exception ? `, exception ${state.exception}` : "")
          );
        }

        // The answer finished.
        state.finishEmitted = true;
        ensureKiroUsage(state, model);
        out().finish();
      },
    },
    { highWaterMark: 16384 },
    { highWaterMark: 16384 }
  );

  return (response.body as ReadableStream<Uint8Array>).pipeThrough(transformStream);
}
