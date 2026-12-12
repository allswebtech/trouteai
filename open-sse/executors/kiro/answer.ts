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
import { addKiroCredits } from "../kiroCredits.ts";
import { claudeCharsPerToken } from "../../config/claudeTokens.ts";
import { getModelContextLimit } from "../../../src/lib/modelCapabilities.ts";
import { isInternalReasoningPlaceholder } from "../../utils/reasoningPlaceholder.ts";

type JsonRecord = Record<string, unknown>;

export type UsageSummary = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  // The thinking part of completion_tokens, estimated from the thinking characters (Kiro sends
  // no count of its own).
  completion_tokens_details?: { reasoning_tokens: number };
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
  // Kiro's credits for this answer (every attempt of it), from meteringEvent. Log only.
  credits?: number;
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
  // Characters of thinking written in this attempt (native frames and the inline split).
  reasoningChars?: number;
  // The longest wait between two chunks of Kiro's answer (ms), over every attempt. Log only.
  maxChunkGapMs?: number;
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

/**
 * The tool names the request declared to Kiro (its tool specs, as the model sees them), for the
 * answer writer: a textual tool call of a declared tool is read, and a call's name gets the
 * declared spelling. Undefined for a request without tools.
 */
export function readKiroDeclaredTools(body: unknown): Array<{ name: string }> | undefined {
  const tools = (
    (body as JsonRecord | null | undefined)?.conversationState as
      | { currentMessage?: { userInputMessage?: { userInputMessageContext?: JsonRecord } } }
      | undefined
  )?.currentMessage?.userInputMessage?.userInputMessageContext?.tools;
  if (!Array.isArray(tools)) return undefined;
  const names: Array<{ name: string }> = [];
  for (const tool of tools) {
    const name = (tool as { toolSpecification?: { name?: unknown } } | null)?.toolSpecification
      ?.name;
    if (typeof name === "string" && name) names.push({ name });
  }
  return names.length > 0 ? names : undefined;
}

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
      // OpenAI has no own value for a full context window; "length" is what its clients read.
      return kiroContextWindowStop(stopReason) ? "length" : "stop";
  }
}

// The stop reasons Kiro is known to send. Any other one is logged (kiroUnknownStopReason).
const KIRO_KNOWN_STOP_REASONS = new Set([
  "END_TURN",
  "TOOL_USE",
  "STOP_SEQUENCE",
  "CONTENT_FILTERED",
  "GUARDRAIL_INTERVENED",
  "MAX_TOKENS",
  "MAX_OUTPUT_TOKENS",
  "LENGTH",
]);

/**
 * A stop reason that says the model's context window is full (Bedrock's
 * MODEL_CONTEXT_WINDOW_EXCEEDED and the like). A Claude client gets it as Anthropic's own
 * `model_context_window_exceeded`, which Claude Code reads; read as a normal end it would take a
 * cut answer as complete.
 */
export function kiroContextWindowStop(stopReason: string | undefined): boolean {
  return typeof stopReason === "string" && /CONTEXT_(WINDOW|LENGTH)/.test(stopReason);
}

/** A stop reason Kiro is not known to send, for one log line: null for a known one or none. */
export function kiroUnknownStopReason(stopReason: string | undefined): string | null {
  if (!stopReason || KIRO_KNOWN_STOP_REASONS.has(stopReason)) return null;
  // The reason is Kiro's own enum word; anything else in it is cut, so no text is logged.
  return stopReason.replace(/[^A-Z0-9_]/g, "").slice(0, 60) || "(not a word)";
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
  if (!(state.usage && state.usage.prompt_tokens > 0)) {
    const fromMetadata = kiroUsageFromMetadata(state, metricsOutput);
    if (fromMetadata) state.usage = fromMetadata;
  }
  addKiroReasoningTokens(state, model);
}

/**
 * The thinking part of the output, estimated from the thinking characters at the model's
 * characters per token, never more than the output count. Before, every Kiro answer was recorded
 * with 0 thinking tokens, so a request that thought long could not be told from one that did not.
 */
export function kiroReasoningTokens(reasoningChars: number, model: string): number {
  if (!(reasoningChars > 0)) return 0;
  const charsPerToken = claudeCharsPerToken(model);
  return charsPerToken
    ? Math.max(1, Math.ceil(reasoningChars / charsPerToken))
    : estimateOutputTokens(reasoningChars);
}

function addKiroReasoningTokens(state: KiroStreamState, model: string) {
  const usage = state.usage;
  if (!usage) return;
  const reasoning = Math.min(
    kiroReasoningTokens(state.reasoningChars || 0, model),
    usage.completion_tokens || 0
  );
  if (reasoning > 0) usage.completion_tokens_details = { reasoning_tokens: reasoning };
  else delete usage.completion_tokens_details;
}

/**
 * The usage from `metadataEvent.usage`, for an answer where neither a metricsEvent nor the
 * context-usage estimate gave a prompt count (before, that answer reported zero or nothing). Its
 * cache counts are attached only here, so numbers of two sources are never mixed in one usage. An
 * output count from a metricsEvent stays; else the frame's own, else the estimate from the length.
 */
function kiroUsageFromMetadata(state: KiroStreamState, metricsOutput: number): UsageSummary | null {
  const meta = state.metadataUsage;
  if (!meta) return null;
  const hasCache = meta.cacheReadTokens > 0 || meta.cacheCreationTokens > 0;
  // Keep a frame that carries only cache counts (a fully cached prompt) instead of dropping it.
  if (meta.inputTokens <= 0 && !hasCache) return null;
  const completion =
    metricsOutput > 0
      ? metricsOutput
      : meta.outputTokens > 0
        ? meta.outputTokens
        : state.usage?.completion_tokens || 0;
  const prompt = meta.inputTokens > 0 ? meta.inputTokens : 0;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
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

  if (state.usage) {
    // Keep real metricsEvent counts; only backfill a missing output count.
    if (!state.usage.completion_tokens && estimatedOutputTokens > 0) {
      state.usage.completion_tokens = estimatedOutputTokens;
      state.usage.total_tokens = (state.usage.prompt_tokens || 0) + state.usage.completion_tokens;
    }
    // A cache-only usage frame set the cache counts but left the prompt at zero: fill it from the
    // context-usage share, so an answer served from Kiro's cache still reports its input while its
    // cache counts are kept. A frame that already gave a prompt count is left untouched.
    if (!(state.usage.prompt_tokens > 0) && contextTokens > 0) {
      state.usage.prompt_tokens = Math.max(0, contextTokens - (state.usage.completion_tokens || 0));
      state.usage.total_tokens =
        (state.usage.prompt_tokens || 0) + (state.usage.completion_tokens || 0);
    }
    return;
  }

  const estimatedInputTokens =
    contextTokens > 0 ? Math.max(0, contextTokens - estimatedOutputTokens) : 0;

  if (estimatedInputTokens <= 0 && estimatedOutputTokens <= 0) return;

  state.usage = {
    prompt_tokens: estimatedInputTokens,
    completion_tokens: estimatedOutputTokens,
    total_tokens: contextTokens > 0 ? contextTokens : estimatedOutputTokens,
  };
}

/** The text a model writes for an earlier turn it sees as "(empty)" in the history. */
export const KIRO_EMPTY_MARK = "(empty)";

/**
 * How many spaces and line breaks around the mark still count as the mark. A held run is never
 * longer than the mark plus this, so a long run of spaces is not kept back (and not re-scanned
 * on every frame): past it, the run goes out as ordinary text.
 */
export const KIRO_EMPTY_MARK_SPACE_LIMIT = 64;

/**
 * Whether a text run can still turn out to be exactly "(empty)" (spaces around it allowed): it
 * is empty or spaces, a start of the mark, or the mark with spaces after it, and not longer
 * than the mark with KIRO_EMPTY_MARK_SPACE_LIMIT spaces.
 */
export function couldBeEmptyMark(text: string): boolean {
  if (text.length > KIRO_EMPTY_MARK.length + KIRO_EMPTY_MARK_SPACE_LIMIT) return false;
  const lead = text.trimStart();
  if (KIRO_EMPTY_MARK.startsWith(lead)) return true;
  return lead.startsWith(KIRO_EMPTY_MARK) && lead.slice(KIRO_EMPTY_MARK.length).trim() === "";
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
  /**
   * The attempt so far (thinking only, its signature never sent) was refused and is asked
   * again: what follows is the next attempt's answer, in the same message.
   */
  dropAttempt(): void;
}

/**
 * The next attempt after a refusal: Kiro's answer to it, how its thinking comes, and the model
 * it asked (when another one: the fallback model).
 */
export type KiroNextAttempt = { response: Response; thinkingExpected: boolean; model?: string };

/**
 * Called when an attempt that has written no answer part yet (only thinking, or nothing) ends
 * without an answer: Kiro refused it (`kind` refusal, Kiro's category), or it failed (`kind`
 * failure: an exception, a stream cut without Kiro's closing frames, a read that broke; the
 * exception type as `category`). Returns the next attempt to read in the same client message, or
 * null to pass the refusal or the error on. `signal` is aborted when the client goes away.
 */
export type KiroRefusalHook = (refusal: {
  kind: "refusal" | "failure";
  category: string;
  explanation: string;
  shownThinking: boolean;
  /** Characters of thinking the attempt showed: dropped when it is asked again. */
  thinkingChars: number;
  signal: AbortSignal;
  /** Stops reading the refused attempt; called before another ask is made. */
  abandon: () => void;
}) => Promise<KiroNextAttempt | null>;

export type KiroAnswerWriterFactory = (
  sink: KiroAnswerSink,
  state: KiroStreamState,
  model: string,
  // The client's own format: "claude" for a Claude client also on the path through OpenAI chunks;
  // the request's input-token estimate, for an answer whose input Kiro does not report.
  // The request's declared tools (readKiroDeclaredTools), read by the Anthropic writer.
  options?: { clientFormat?: string; inputEstimate?: () => number; declaredTools?: unknown }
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
 * @param opts.onRefusal  Asked when Kiro refuses before any answer part (see KiroRefusalHook).
 *   Thinking goes to the client as it comes; the one signature that closes it is held while
 *   the attempt has shown only thinking, so a refused attempt asked again leaves an unsigned
 *   thinking block, never a signed one.
 * @param opts.signal     The request's signal: also stops a next attempt being asked.
 */
export function kiroAnswerStream(
  response: Response,
  model: string,
  opts: {
    thinkingExpected?: boolean;
    limits?: KiroClientLimits | null;
    onRefusal?: KiroRefusalHook | null;
    signal?: AbortSignal | null;
    clientFormat?: string;
    inputEstimate?: () => number;
    declaredTools?: unknown;
    // Called for every refusal Kiro sends in this answer (each attempt), for the refusal counts.
    onRefusalSeen?: ((category: string) => void) | null;
  },
  createWriter: KiroAnswerWriterFactory
): ReadableStream<Uint8Array> {
  let thinkingExpected = !!opts.thinkingExpected;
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
  let buffer = new ByteQueue();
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
    reasoningChars: 0,
    maxChunkGapMs: 0,
    thinking: thinkingExpected ? { thinkingMode: false, pendingTag: "" } : undefined,
    contextWindowTokens: getModelContextLimit("kiro", model) || KIRO_DEFAULT_CONTEXT_WINDOW,
  };
  let writer: KiroAnswerWriter | null = null;
  const out = (): KiroAnswerWriter => writer as KiroAnswerWriter;

  // The signature that closes this attempt's thinking, held while the attempt has shown only
  // thinking: Kiro can refuse after it (REASONING_EXTRACTION), and an attempt asked again must
  // not leave a signed block. It goes out just before anything else is written, at the end, or
  // with a refusal that is passed on: in Kiro's own order, so a client sees the same events.
  let heldSignature = "";
  // An answer part (visible text or a tool call) was written in this attempt: a refusal after it
  // is passed on, never asked again.
  let answerPart = false;
  // The client got a content block in this answer (text, thinking or a tool call), across
  // attempts: what went out before a re-ask stays out.
  let clientPart = false;
  // The current text run (the text between two other parts): held while it can still be
  // "(empty)" (runText), or going out as it comes (runOpen). See emitText.
  let runText = "";
  let runOpen = false;
  let emptyMarksLeftOut = 0;
  const releaseSignature = () => {
    if (!heldSignature) return;
    const signature = heldSignature;
    heldSignature = "";
    out().signature(signature);
  };

  const passText = (text: string) => {
    // Whitespace before the first answer part is not one: it neither releases the held
    // signature nor stops a re-ask (a signed block must not stand before a dropped attempt). It
    // is still written; the writers keep spaces before the first text block (rule of 1.1.3).
    if (answerPart || text.trim() !== "") {
      releaseSignature();
      answerPart = true;
      clientPart = true;
    }
    out().text(text);
  };
  // A model that sees its earlier tool turns as "(empty)" in the history copies it, and writes
  // "(empty)" as text before its next tool call; passed on, the client sends it back and the
  // pattern feeds itself. So the start of each text run is held while the run can still be
  // exactly "(empty)", and a run that is only that is left out. Any other start goes out at
  // once: ordinary text is not delayed.
  const emitText = (text: string) => {
    if (!text) return;
    if (runOpen) {
      passText(text);
      return;
    }
    runText += text;
    if (couldBeEmptyMark(runText)) return;
    const held = runText;
    runText = "";
    runOpen = true;
    passText(held);
  };
  // The text run ends: thinking, a tool call, the finish or an error follows. A held "(empty)"
  // is left out, except when it is the whole answer: a Claude client takes an answer with no
  // content block as an error, and a wanted empty reply must not become one.
  const endTextRun = (atFinish = false) => {
    runOpen = false;
    if (!runText) return;
    const held = runText;
    runText = "";
    if (held.trim() === KIRO_EMPTY_MARK && !(atFinish && !clientPart)) {
      emptyMarksLeftOut++;
      return;
    }
    passText(held);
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
      let keep = Math.max(0, maxChars - emittedChars);
      // Never half of a surrogate pair (an emoji, for example): the cut goes before it.
      const last = keep > 0 ? piece.charCodeAt(keep - 1) : 0;
      if (last >= 0xd800 && last <= 0xdbff) keep--;
      piece = piece.slice(0, keep);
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
    endTextRun();
    releaseSignature();
    if (!isInternalReasoningPlaceholder(text)) clientPart = true;
    out().reasoning(text, false);
    state.reasoningChunkCount = (state.reasoningChunkCount ?? 0) + 1;
    state.reasoningChars = (state.reasoningChars ?? 0) + text.length;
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
  // One line per answer with Kiro's credits (an attempt that was asked again counts too).
  // The models the attempts of this answer asked, in order (one name when it was one model): the
  // credits line names the model that did the work, after the ones that were refused.
  const attemptModels = [model];
  const logCredits = () => {
    logStreamShape();
    if (state.credits === undefined) return;
    console.log(
      `[Kiro] ${attemptModels.join(" > ")} credits=${Math.round(state.credits * 10000) / 10000}`
    );
  };
  // A stop reason Kiro is not known to send: one line for the answer, by structure only (the
  // reason word and the frame counts), so a new reason is seen before it is mapped.
  const logUnknownStop = () => {
    const unknown = kiroUnknownStopReason(state.stopReason);
    if (!unknown) return;
    console.warn(
      `[Kiro] ${attemptModels[attemptModels.length - 1]} unknown stop reason ${unknown}` +
        ` (sent as ${kiroAnswerFinishReason(state)}): frames ${JSON.stringify(state.frameCounts || {})}`
    );
  };
  // One line per finished answer: how long it thought and the longest wait between two chunks,
  // so a slow or weak answer can be told apart afterwards (a long silence of Kiro, or a short
  // thought).
  function logStreamShape() {
    console.log(
      `[Kiro] ${attemptModels[attemptModels.length - 1]} stream: thinking ${state.reasoningChars || 0} chars` +
        `, longest gap between chunks ${Math.round((state.maxChunkGapMs || 0) / 100) / 10}s` +
        (emptyMarksLeftOut > 0 ? `, "(empty)" texts left out ${emptyMarksLeftOut}` : "")
    );
  }
  const finishEarly = (): true => {
    if (!state.finishEmitted) {
      endTextRun(true);
      state.finishEmitted = true;
      logCredits();
      releaseSignature();
      ensureKiroUsage(state, model);
      out().finish();
    }
    return true;
  };

  // The upstream being read: Kiro's answer, or the next attempt after a refusal.
  let reader = (response.body as ReadableStream<Uint8Array>).getReader();
  // Aborted when the client stops reading: it also stops a next attempt being asked.
  const stopped = new AbortController();
  const hookSignal = opts.signal ? AbortSignal.any([opts.signal, stopped.signal]) : stopped.signal;
  let closed = false;
  // A damaged frame was read: the attempt is read as cut at that point.
  let brokenFrame = false;

  /**
   * Kiro refused an attempt that wrote no answer part: the executor may ask again. The next
   * attempt is read in place of this one, in the same client message: the thinking block that
   * is open is closed without its signature, and what the attempt left is dropped.
   */
  const askAgain = async (meta: {
    kind: "refusal" | "failure";
    category: string;
    explanation: string;
  }): Promise<boolean> => {
    if (!opts.onRefusal || answerPart || cut || state.finishEmitted || hookSignal.aborted) {
      return false;
    }
    const next = await opts.onRefusal({
      kind: meta.kind,
      category: meta.category,
      explanation: meta.explanation,
      shownThinking: (state.reasoningChunkCount ?? 0) > 0,
      thinkingChars: state.reasoningChars ?? 0,
      signal: hookSignal,
      abandon: () => void reader.cancel().catch(() => {}),
    });
    if (!next) return false;
    if (closed) {
      await next.response.body?.cancel().catch(() => {});
      return true;
    }
    const previous = reader;
    previous.cancel().catch(() => {});
    reader = (next.response.body ?? new ReadableStream<Uint8Array>()).getReader();
    buffer = new ByteQueue();
    heldSignature = "";
    heldText = "";
    // Text the refused attempt held back (only ever a start of "(empty)") goes with it.
    runText = "";
    runOpen = false;
    out().dropAttempt();
    thinkingExpected = next.thinkingExpected;
    if (next.model && next.model !== attemptModels[attemptModels.length - 1]) {
      attemptModels.push(next.model);
    }
    state.thinking = thinkingExpected ? { thinkingMode: false, pendingTag: "" } : undefined;
    // What tells whether the answer finished, and its counts, are the next attempt's own.
    state.stopReason = undefined;
    state.refusalDetails = undefined;
    state.stopSeen = false;
    state.hasContextUsage = false;
    state.hasMeteringEvent = false;
    state.contextUsagePercentage = 0;
    state.usage = undefined;
    state.metadataUsage = undefined;
    state.exception = undefined;
    state.totalContentLength = 0;
    state.reasoningChunkCount = 0;
    state.reasoningChars = 0;
    return true;
  };

  /** Read one chunk of Kiro's answer. True when nothing more is to be read. */
  // performance.now: monotonic, and it leaves Date.now (ids, created, the cut timer) alone.
  let lastChunkAt = performance.now();
  const readChunk = async (chunk: Uint8Array): Promise<boolean> => {
    if (state.finishEmitted) return true;
    const now = performance.now();
    state.maxChunkGapMs = Math.max(state.maxChunkGapMs || 0, now - lastChunkAt);
    lastChunkAt = now;
    {
      buffer.push(chunk);

      // Parse every whole frame in the buffer. Each pass takes at least 16 bytes, so the loop
      // ends; a cap here left frames unread when Kiro's last chunk held more than the cap.
      while (buffer.length >= 16) {
        const totalLength = buffer.peekUint32BE(0);

        if (!totalLength || totalLength < 16 || totalLength > buffer.length) break;

        const eventData = buffer.read(totalLength);
        if (!eventData) break;

        const event = parseEventFrame(eventData);
        if (!event) {
          // A frame whose checksum (or framing) is wrong: what follows cannot be trusted. The attempt
          // ends here as if cut (asked again while only thinking was shown, else an error unless Kiro
          // had closed the answer already), never with the frame silently left out.
          console.warn(`[Kiro] ${model} answer has a damaged frame; read as cut there`);
          state.exception = "damaged frame";
          brokenFrame = true;
          return false;
        }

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
              // While the attempt has shown only thinking, it is asked again in the same
              // message (1.1.4 held thinking, so this was a failure before content then).
              if (await askAgain({ kind: "failure", category: exceptionType, explanation: text })) {
                return closed;
              }
              console.warn(
                `[Kiro] ${model} answer stopped by ${state.exception}: frames ${JSON.stringify(state.frameCounts)}; sent to the client as an error`
              );
              endTextRun();
              state.finishEmitted = true;
              releaseSignature();
              out().error(kiroStreamErrorOf(exceptionType, text, p?.reason));
              return true;
            }
          }
        }

        // Track total content length for token estimation
        if (!state.totalContentLength) state.totalContentLength = 0;
        if (!state.contextUsagePercentage) state.contextUsagePercentage = 0;

        // After a stop sequence / max_tokens cut only the closing usage frames matter;
        // they normally follow at once. Do not wait long for a model that keeps writing.
        if (cut && KIRO_CONTENT_EVENTS.has(eventType)) {
          if (Date.now() - cutAt > 2500) return finishEarly();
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
              if (answerPart) {
                out().signature(signature);
              } else {
                releaseSignature();
                heldSignature = signature;
              }
            }
            // Encrypted reasoning (`{redactedContent}`, the SDK's ReasoningContentEvent
            // shape): passed on so a Claude client gets a `redacted_thinking` block and sends
            // it back; Kiro reads it from `reasoningContent.redactedContent` in the history.
            const redacted =
              typeof rp?.redactedContent === "string" ? (rp.redactedContent as string) : "";
            if (redacted) {
              state.hasReasoningContent = true;
              endTextRun();
              clientPart = true;
              releaseSignature();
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
              // Text held back as a possible start of a stop sequence goes out before the tool call: a
              // stop sequence cannot run across it, and it must not follow the tool block.
              if (gated && !cut && heldText) writeText("", true);
              endTextRun();
              releaseSignature();
              answerPart = true;
              clientPart = true;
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
            if (meta.refused) opts.onRefusalSeen?.(meta.category);
            // A refusal before any answer part: the executor may ask again, and the next
            // attempt is read in this one's place.
            if (meta.refused && (await askAgain({ kind: "refusal", ...meta }))) return closed;
            // A refusal after an answer part cannot be asked again (the part reached the
            // client): it is passed on, and a Claude client then does not run its tool calls.
            if (meta.refused && answerPart) {
              console.warn(
                `[Kiro] ${attemptModels[attemptModels.length - 1]} refused after its answer began (${meta.category || "content filtered"}, tool calls ${state.hasToolCalls ? state.seenToolIds.size : 0}); passed on to the client`
              );
            }
            releaseSignature();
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
          if (cut) return finishEarly();
        }

        // meteringEvent: Kiro's closing frame with the credits the answer cost
        // ({unit: "credit", usage: 0.12}). Kept for the log (never sent to the client, never a
        // cost): the only sign of how much of the prompt Kiro reused (an equal history cost 27 %
        // of a cold send). A malformed frame adds nothing and never fails the answer.
        if (eventType === "meteringEvent") {
          state.hasMeteringEvent = true;
          state.credits = addKiroCredits(state.credits, event.payload);
        }

        // Handle metricsEvent for token usage
        if (eventType === "metricsEvent") {
          // Extract usage data from metricsEvent payload
          const metrics = event.payload?.metricsEvent || event.payload;
          if (metrics && typeof metrics === "object") {
            const m = metrics as JsonRecord;
            // A Kiro usage frame carries either the Bedrock spelling (inputTokens / outputTokens)
            // or the OpenAI one (prompt_tokens / completion_tokens); read whichever is present.
            const firstNumber = (...values: unknown[]) =>
              (values.find((v) => typeof v === "number" && Number.isFinite(v) && v >= 0) as
                number | undefined) || 0;
            const inputTokens = firstNumber(m.inputTokens, m.prompt_tokens);
            const outputTokens = firstNumber(m.outputTokens, m.completion_tokens);
            const cacheReadTokens = firstNumber(
              m.cacheReadInputTokens,
              m.cacheReadTokens,
              m.cache_read_input_tokens
            );
            const cacheCreationTokens = firstNumber(
              m.cacheWriteInputTokens,
              m.cacheCreationTokens,
              m.cache_creation_input_tokens
            );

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
            } else if (cacheReadTokens > 0 || cacheCreationTokens > 0) {
              // Cache counts can arrive on a frame with no input/output totals (an answer served
              // entirely from Kiro's prompt cache). Keep them instead of dropping the whole frame;
              // ensureKiroUsage then fills the totals from the context-usage share.
              state.usage = {
                prompt_tokens: state.usage?.prompt_tokens || 0,
                completion_tokens: state.usage?.completion_tokens || 0,
                total_tokens: state.usage?.total_tokens || 0,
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
    }
    return false;
  };

  /** Kiro's answer ended: what is still held goes out, then the finish or the error. */
  const finishAtEnd = () => {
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
          endTextRun();
          if (!isInternalReasoningPlaceholder(reasoning)) clientPart = true;
          out().reasoning(reasoning, true);
        }
      );
    }

    // Text held back as a possible start of a stop sequence that never completed.
    if (gated && !cut) writeText("", true);
    // The last text run ends with the answer (or with its error).
    endTextRun(true);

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
      releaseSignature();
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
    logUnknownStop();

    // The answer finished.
    state.finishEmitted = true;
    logCredits();
    releaseSignature();
    ensureKiroUsage(state, model);
    out().finish();
  };

  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        writer = createWriter(controller, state, model, {
          clientFormat: opts.clientFormat || "",
          inputEstimate: opts.inputEstimate,
          declaredTools: opts.declaredTools,
        });
      },
      async pull(controller) {
        // Reads on while there is room in the queue: a chunk that writes nothing (a frame cut in
        // two, a usage frame) is followed by the next read at once.
        try {
          for (;;) {
            if (closed) return;
            let read: ReadableStreamReadResult<Uint8Array>;
            try {
              if (brokenFrame) {
                brokenFrame = false;
                reader.cancel().catch(() => {});
                read = { done: true, value: undefined };
              } else {
                read = await reader.read();
              }
            } catch (error) {
              // Kiro's connection broke: like a cut, asked again while only thinking was shown.
              if (closed) return;
              const failure = { kind: "failure" as const, category: "read", explanation: "" };
              if (await askAgain(failure)) continue;
              throw error;
            }
            const { done, value } = read;
            if (closed) return;
            if (done) {
              // Cut without Kiro's closing frames while only thinking was shown: asked again.
              if (
                !kiroAnswerClosed(state) &&
                (await askAgain({ kind: "failure", category: "cut", explanation: "" }))
              ) {
                continue;
              }
              finishAtEnd();
              closed = true;
              controller.close();
              return;
            }
            if (!value) continue;
            if (await readChunk(value)) {
              if (closed) return;
              closed = true;
              reader.cancel().catch(() => {});
              controller.close();
              return;
            }
            // Kiro is read ahead of the client up to the queue's limit, as through a pipe.
            if (closed || (controller.desiredSize ?? 1) <= 0) return;
          }
        } catch (error) {
          if (closed) return;
          closed = true;
          reader.cancel().catch(() => {});
          controller.error(error);
        }
      },
      cancel(reason) {
        closed = true;
        stopped.abort(reason);
        return reader.cancel(reason).catch(() => {});
      },
    },
    { highWaterMark: 16384 }
  );
}
