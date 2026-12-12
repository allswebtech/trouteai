/**
 * Kiro to Claude (Anthropic Messages) response translator: one step from Kiro's answer to the
 * Messages API's events, with no OpenAI chunk in between. Kiro's rules (event-stream parsing,
 * refusals, thinking, tool-input assembly, `_clientLimits`, kiroAnswerClosed) are read once in
 * executors/kiro/answer.ts; this file writes what it reads:
 * - createClaudeAnswerWriter: the executor's writer for a request the Claude translator built.
 *   message_start, then each content block started, written and stopped before the next one
 *   (indexes from 0), message_delta (stop_reason, stop_sequence, usage), message_stop; or an
 *   error event when the answer fails after it started. Tool input is streamed as
 *   input_json_delta pieces that add up to exactly the final JSON, also when Kiro sends the
 *   input as a growing object.
 * - kiroToClaudeResponse: the registered translator the stream pipeline runs on those events
 *   (the request's input-token estimate in message_start, tool names given back as the client
 *   sent them, the usage and finish for the logs, an error handed to stream.ts as
 *   `upstreamError` so the client stream ends with Anthropic's error event).
 * - assembleKiroClaudeMessage: the non-streaming answer, the Message those events build.
 * The text rules Claude clients rely on (whitespace before a text block, `<invoke>` blocks a
 * model writes as text, the internal reasoning placeholder, the Read tool's input shim) are the
 * ones openai-to-claude.ts uses, shared, not copied.
 */
import { randomInt } from "node:crypto";
import { register } from "../registry.ts";
import { FORMATS } from "../formats.ts";
import {
  claudeFinalEvents,
  claudeUsageFromOpenAI,
  extractXmlInvokeBlocks,
  normalizeToolName,
  structuredToolCallsOnly,
  takeTextAfterLeadingWhitespace,
  type XmlToolCall,
} from "./openai-to-claude.ts";
import { hasToolCallShim, applyToolCallShimToBuffer } from "../helpers/toolCallShim.ts";
import { declaredToolNames } from "../helpers/claudeToolName.ts";
import { appendToolCallArgumentDelta } from "../../utils/toolCallArguments.ts";
import { hasDsmlToolCalls, parseDsmlToolCalls } from "../../utils/dsmlToolCalls.ts";
import { needsDotsParsing, parseDotsToolCalls } from "../../utils/dotsToolCalls.ts";
import {
  isInternalReasoningPlaceholder,
  stripInternalReasoningPlaceholder,
} from "../../utils/reasoningPlaceholder.ts";
import { hasValidUsage } from "../../utils/usageTracking.ts";
import {
  kiroAnswerFinishReason,
  kiroContextWindowStop,
  kiroFinishReason,
  type KiroAnswerSink,
  type KiroAnswerWriter,
  type KiroStreamError,
  type KiroStreamState,
} from "../../executors/kiro/answer.ts";

type JsonRecord = Record<string, unknown>;

const ENCODER = new TextEncoder();
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function base62(length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += BASE62[randomInt(62)];
  return out;
}

/** A Messages API message id (`msg_` and 24 random letters and digits). */
export function newClaudeMessageId(): string {
  return `msg_${base62(24)}`;
}

/** A tool-use id as the Messages API writes them: `toolu_`, then Kiro's own id. */
export function claudeToolUseId(kiroId: string): string {
  if (/^toolu_[A-Za-z0-9_-]+$/.test(kiroId)) return kiroId;
  const tail = kiroId.replace(/^tooluse_/, "").replace(/[^A-Za-z0-9_-]/g, "_");
  return `toolu_${tail || base62(24)}`;
}

/**
 * The part of a growing JSON value's text that its later, longer versions start with: all but
 * the closing brackets at the end and the last value while it can still grow (a string's
 * closing quote, a number, a literal). Kiro sends tool input as an object that grows, so its
 * JSON is streamed up to here and the rest follows when the object is complete.
 */
export function stableJsonPrefix(json: string): string {
  let end = json.length;
  while (end > 0 && (json[end - 1] === "}" || json[end - 1] === "]")) end--;
  if (end === 0) return "";
  const last = json[end - 1];
  if (last === '"') {
    let cut = end - 1;
    // Half of a surrogate pair is written as an escape now and as the character later.
    const halfPair = /\\u[dD][89abAB][0-9a-fA-F]{2}$/.exec(json.slice(0, cut));
    if (halfPair) cut -= halfPair[0].length;
    return json.slice(0, cut);
  }
  if (last === "{" || last === "[" || last === "," || last === ":") return json.slice(0, end);
  let start = end;
  while (start > 0 && /[0-9A-Za-z.+-]/.test(json[start - 1])) start--;
  return json.slice(0, start);
}

/** Each object's keys in the order they first appeared, over the versions of a growing value. */
export type JsonKeyOrder = {
  keys: string[];
  seen: Set<string>;
  children: Map<string, JsonKeyOrder>;
};

export function newJsonKeyOrder(): JsonKeyOrder {
  return { keys: [], seen: new Set(), children: new Map() };
}

function childKeyOrder(order: JsonKeyOrder, key: string): JsonKeyOrder {
  let child = order.children.get(key);
  if (!child) {
    child = newJsonKeyOrder();
    order.children.set(key, child);
  }
  return child;
}

/**
 * `value` as JSON with each object's keys in the order they first appeared (`order`, which this
 * updates). JSON.stringify writes keys such as "2" first, so a key like that arriving later in a
 * growing object would otherwise move in front of text already streamed.
 */
export function orderedJson(value: unknown, order: JsonKeyOrder): string {
  if (Array.isArray(value)) {
    const items = value.map((item, i) => orderedJson(item, childKeyOrder(order, String(i))));
    return `[${items.join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const record = value as JsonRecord;
    for (const key of Object.keys(record)) {
      if (order.seen.has(key)) continue;
      order.seen.add(key);
      order.keys.push(key);
    }
    const members: string[] = [];
    for (const key of order.keys) {
      if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
      members.push(`${JSON.stringify(key)}:${orderedJson(record[key], childKeyOrder(order, key))}`);
    }
    return `{${members.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

type ToolCall = {
  kiroIndex: number;
  id: string;
  name: string;
  /** The Read tool and others get their input checked as a whole (toolCallShim.ts). */
  shimmed: boolean;
  /** The text pieces joined (Kiro sends deltas), and whether any held more than whitespace. */
  args: string;
  hasText: boolean;
  /**
   * The latest input Kiro sent as a growing object: the reader's JSON of it (`canonical`), and
   * the same value with its keys in the order they first appeared (`snapshot`, `keyOrder`).
   */
  canonical: string;
  snapshot: string;
  keyOrder: JsonKeyOrder;
  /** The input came as an object first: a text piece of only whitespace is not part of it. */
  objectForm: boolean;
  /** What has been sent as input_json_delta, and whether that is `args` as it is. */
  streamed: string;
  streamedIsArgs: boolean;
  blockIndex: number;
  started: boolean;
  closed: boolean;
  lateLogged: boolean;
};

type OpenBlock = {
  kind: "thinking" | "text" | "tool";
  index: number;
  tool?: ToolCall;
  // A thinking block got its signature: thinking after it is a block of its own.
  signed?: boolean;
};
type Pending = { toolIndex: number | null; run: () => void };
// Claude Code's Read takes its path as `file_path`. The shim moves an alias the model wrote
// (`path`, `filePath`) there and drops the alias; without a schema it would send both spellings.
// Only the exact name "Read" is Claude Code's: another client's `read` (OpenCode's `filePath`,
// pi's `path`) gets its input as Kiro sent it, since the shim lookup ignores case.
const CLAUDE_CODE_READ_PATH_SCHEMA = { type: "object", properties: { file_path: { type: "string" } } };
const shimSchemaFor = (name: string) =>
  name === "Read" ? CLAUDE_CODE_READ_PATH_SCHEMA : undefined;
const shimsTool = (name: string) =>
  name === "Read" || (name.toLowerCase() !== "read" && hasToolCallShim(name));

/** A tool call the DSML or Dots reader found, in the shape of the `<invoke>` ones. */
function asTextToolCall(call: { id: string; function: { name: string; arguments: string } }) {
  let args: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(call.function.arguments);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed;
  } catch {
    // The readers write JSON themselves; an unreadable one is a call without input.
  }
  return { id: call.id, name: call.function.name, args };
}

export function createClaudeAnswerWriter(
  sink: KiroAnswerSink,
  state: KiroStreamState,
  model: string,
  options: {
    inputEstimate?: () => number;
    /**
     * The request's tools (a tools array or a name-keyed Map). With them a textual tool call
     * of a declared tool in the JSON shapes (<tool_call>, TOOL_CALL) is read too, and a call's
     * name gets the declared spelling ("read" vs "Read"); without them only `<invoke>` is read
     * and names stay as written.
     */
    declaredTools?: unknown;
  } = {}
): KiroAnswerWriter {
  const send = (event: JsonRecord) =>
    sink.enqueue(ENCODER.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
  let nextIndex = 0;
  let open: OpenBlock | null = null;
  const tools = new Map<number, ToolCall>();
  // Events that came while a tool call's block was open and not complete: a block is written
  // whole before the next one starts, so they wait (Kiro sends one tool call after the other;
  // this keeps an answer that mixes them in one piece).
  const pending: Pending[] = [];
  let finishing = false;
  const held: { _leadingWhitespace?: string } = {};
  const invoke: { _xmlInvokeBuffer?: string } = { _xmlInvokeBuffer: "" };
  // DeepSeek's DSML markup and Dots blocks: an unfinished one waits here for the next text.
  const markup: { dsml: string; dots: string } = { dsml: "", dots: "" };
  const xmlToolCalls: XmlToolCall[] = [];
  // A Claude model: tool calls come only as Kiro's tool frames (structuredToolCallsOnly).
  const structuredOnly = structuredToolCallsOnly("kiro", model);
  const declared =
    options.declaredTools === undefined ? undefined : declaredToolNames(options.declaredTools);
  const declaredToolList = Array.isArray(options.declaredTools) ? options.declaredTools : [];
  const isDeclared = declared
    ? (name: string) => declared.exact.has(name) || declared.byLower.has(name.toLowerCase())
    : undefined;

  const openBlock = (kind: OpenBlock["kind"], contentBlock: JsonRecord, tool?: ToolCall) => {
    const index = nextIndex++;
    open = { kind, index, tool };
    send({ type: "content_block_start", index, content_block: contentBlock });
    return index;
  };
  const delta = (index: number, d: JsonRecord) =>
    send({ type: "content_block_delta", index, delta: d });

  /** The input JSON openai-to-claude assembles from Kiro's pieces, at the end of a tool call. */
  const finalArgs = (tool: ToolCall): string => {
    let args = tool.snapshot ? appendToolCallArgumentDelta(tool.args, tool.snapshot) : tool.args;
    if (!tool.snapshot && !tool.hasText) args = appendToolCallArgumentDelta(args, "{}");
    return args;
  };
  /** Send what `upTo` adds to the input sent so far; nothing while it does not extend it. */
  const streamArgs = (tool: ToolCall, upTo: string) => {
    if (tool.shimmed || !upTo.startsWith(tool.streamed)) return;
    const piece = upTo.slice(tool.streamed.length);
    if (!piece) return;
    tool.streamed = upTo;
    tool.streamedIsArgs = upTo === tool.args;
    delta(tool.blockIndex, { type: "input_json_delta", partial_json: piece });
  };
  const closeTool = (tool: ToolCall) => {
    const args = finalArgs(tool);
    if (tool.shimmed) {
      delta(tool.blockIndex, {
        type: "input_json_delta",
        partial_json: applyToolCallShimToBuffer(tool.name, args, shimSchemaFor(tool.name)),
      });
    } else if (args.startsWith(tool.streamed)) {
      streamArgs(tool, args);
    } else {
      console.warn(
        `[Kiro] ${model} tool call ${tool.name}: its input changed in a way that cannot be streamed; the client gets what was sent`
      );
    }
    tool.closed = true;
    send({ type: "content_block_stop", index: tool.blockIndex });
  };
  /** Input Kiro sent for a tool call after its stop (its block is closed): not sent. */
  const lateInput = (tool: ToolCall) => {
    if (tool.lateLogged) return;
    tool.lateLogged = true;
    console.warn(`[Kiro] ${model} tool call ${tool.name}: input arrived after its end`);
  };
  /**
   * The input as a growing object, from the reader's JSON of it: streamed up to the part its
   * later versions start with (stableJsonPrefix), while no text pieces came.
   */
  const takeSnapshot = (tool: ToolCall, json: string) => {
    if (json === tool.canonical) return;
    // An empty object after one with content adds nothing (it would drop what came).
    if (json === "{}" && tool.canonical) return;
    if (!tool.canonical && !tool.args) tool.objectForm = true;
    tool.canonical = json;
    let value: unknown;
    try {
      value = JSON.parse(json);
    } catch {
      value = undefined;
    }
    tool.snapshot = value === undefined ? json : orderedJson(value, tool.keyOrder);
    if (!tool.args) streamArgs(tool, stableJsonPrefix(tool.snapshot));
  };
  const closeOpen = () => {
    const block = open;
    if (!block) return;
    open = null;
    if (block.kind === "tool" && block.tool) closeTool(block.tool);
    else send({ type: "content_block_stop", index: block.index });
  };
  const blockingTool = (): ToolCall | null =>
    !finishing && open?.kind === "tool" && open.tool ? open.tool : null;

  const drain = () => {
    while (pending.length > 0) {
      // The open tool call's own events first; the others wait for its stop (or the end).
      const current = open?.kind === "tool" && open.tool ? open.tool : null;
      let at = current ? pending.findIndex((p) => p.toolIndex === current.kiroIndex) : -1;
      if (at === -1) {
        if (blockingTool()) return;
        at = 0;
      }
      const [item] = pending.splice(at, 1);
      item.run();
    }
  };
  /** Run now, or after the open tool call when this event is for another block. */
  const schedule = (toolIndex: number | null, run: () => void) => {
    const blocker = blockingTool();
    if (blocker && blocker.kiroIndex !== toolIndex) {
      pending.push({ toolIndex, run });
      return;
    }
    const tool = toolIndex === null ? null : tools.get(toolIndex);
    if (tool && !tool.started && pending.some((p) => p.toolIndex === toolIndex)) {
      // Its start is still waiting: keep the order of its own events.
      pending.push({ toolIndex, run });
      return;
    }
    run();
  };

  const writeText = (raw: string) => {
    const text = takeTextAfterLeadingWhitespace(
      held,
      stripInternalReasoningPlaceholder(raw),
      open?.kind === "text",
      !!invoke._xmlInvokeBuffer
    );
    if (!text) return;
    if (open && open.kind !== "text") closeOpen();
    // A tool call some models write in the text (DSML, a Dots block, an `<invoke>` block) becomes
    // a tool call, as in openai-to-claude.ts (not for a Claude model, whose such text is prose).
    const { cleaned, toolCalls } = structuredOnly
      ? { cleaned: text, toolCalls: [] as XmlToolCall[] }
      : readTextToolCalls(text);
    if (toolCalls.length > 0) {
      if (open?.kind === "text") closeOpen();
      xmlToolCalls.push(...toolCalls);
    }
    if (!cleaned) return;
    const index =
      open?.kind === "text" ? open.index : openBlock("text", { type: "text", text: "" });
    delta(index, { type: "text_delta", text: cleaned });
  };
  const readTextToolCalls = (text: string): { cleaned: string; toolCalls: XmlToolCall[] } => {
    const dsmlInput = markup.dsml + text;
    markup.dsml = "";
    let afterDsml = dsmlInput;
    const dsmlCalls: XmlToolCall[] = [];
    if (hasDsmlToolCalls(dsmlInput)) {
      const result = parseDsmlToolCalls(dsmlInput);
      markup.dsml = result.holdback;
      afterDsml = result.content;
      dsmlCalls.push(...result.toolCalls.map(asTextToolCall));
    }
    const dotsInput = markup.dots + afterDsml;
    markup.dots = "";
    let afterDots = dotsInput;
    const dotsCalls: XmlToolCall[] = [];
    if (needsDotsParsing(dotsInput)) {
      const result = parseDotsToolCalls(dotsInput, { tools: declaredToolList });
      markup.dots = result.holdback || "";
      afterDots = result.content;
      dotsCalls.push(...result.toolCalls.map(asTextToolCall));
    }
    const xml = extractXmlInvokeBlocks(afterDots, invoke, isDeclared);
    return { cleaned: xml.cleaned, toolCalls: [...xml.toolCalls, ...dsmlCalls, ...dotsCalls] };
  };
  // Text held back while an `<invoke>` block, a DSML or a Dots opener was still open: no later
  // text can close it, so it was prose and goes to the client as text. Oldest first: the DSML
  // reader runs first and the `<invoke>` reader last.
  const releaseHeldText = () => {
    const text = (invoke._xmlInvokeBuffer || "") + markup.dots + markup.dsml;
    invoke._xmlInvokeBuffer = "";
    markup.dsml = "";
    markup.dots = "";
    if (!text) return;
    if (open && open.kind !== "text") closeOpen();
    const index =
      open?.kind === "text" ? open.index : openBlock("text", { type: "text", text: "" });
    delta(index, { type: "text_delta", text });
  };
  // Kiro reported no context share (no input count): the final usage gets the request's input
  // estimate instead of input 0, marked for the stream pipeline, which writes its own estimate
  // there (the one of message_start) and drops the mark (kiroToClaudeResponse).
  let inputEstimated = false;
  const withInputEstimate = (usage: JsonRecord): JsonRecord => {
    if ((usage.input_tokens as number) > 0 || (usage.cache_read_input_tokens as number) > 0) {
      return usage;
    }
    const estimate = Math.floor(options.inputEstimate?.() || 0);
    if (estimate <= 0) return usage;
    inputEstimated = true;
    return { ...usage, input_tokens: estimate };
  };
  const thinkingIndex = () =>
    open?.kind === "thinking" && !open.signed
      ? open.index
      : (closeOpen(), openBlock("thinking", { type: "thinking", thinking: "", signature: "" }));

  return {
    start() {
      send({
        type: "message_start",
        message: {
          id: newClaudeMessageId(),
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          // The input count follows in message_delta; the stream pipeline puts its estimate
          // here, as the Messages API sends an input count up front. Nothing is known about
          // the cache yet: null, not a claimed 0.
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_creation_input_tokens: null,
            cache_read_input_tokens: null,
          },
        },
      });
    },
    reasoning(text) {
      if (!text || isInternalReasoningPlaceholder(text)) return;
      schedule(null, () => delta(thinkingIndex(), { type: "thinking_delta", thinking: text }));
    },
    signature(signature) {
      // It closes the thinking block its reasoning text opened. With no such block open (the
      // reasoning was only the internal placeholder, or text came first) there is no reasoning
      // for it to sign, and a block holding only a signature is left out.
      schedule(null, () => {
        if (open?.kind !== "thinking") return;
        open.signed = true;
        delta(open.index, { type: "signature_delta", signature });
      });
    },
    redacted(data) {
      schedule(null, () => {
        closeOpen();
        const index = nextIndex++;
        send({
          type: "content_block_start",
          index,
          content_block: { type: "redacted_thinking", data },
        });
        send({ type: "content_block_stop", index });
      });
    },
    text(text) {
      schedule(null, () => writeText(text));
    },
    toolStart(index, id, name) {
      const tool: ToolCall = {
        kiroIndex: index,
        id: claudeToolUseId(id),
        name,
        shimmed: shimsTool(name),
        args: "",
        hasText: false,
        canonical: "",
        snapshot: "",
        keyOrder: newJsonKeyOrder(),
        objectForm: false,
        streamed: "",
        streamedIsArgs: true,
        blockIndex: -1,
        started: false,
        closed: false,
        lateLogged: false,
      };
      tools.set(index, tool);
      schedule(index, () => {
        // A cut opener still held ("Running the TES" + "T") is text of the block before the
        // call: no later text completes it once a structured call starts.
        releaseHeldText();
        closeOpen();
        tool.started = true;
        tool.blockIndex = openBlock(
          "tool",
          { type: "tool_use", id: tool.id, name: tool.name, input: {} },
          tool
        );
      });
    },
    toolArgs(index, _id, fragment) {
      const tool = tools.get(index);
      if (!tool) return;
      schedule(index, () => {
        if (tool.closed) {
          if (fragment) lateInput(tool);
          return;
        }
        // An empty piece adds nothing, and one of only whitespace after an object is not part
        // of it (Kiro's closing frame can carry `input: ""`).
        if (!fragment || (tool.objectForm && fragment.trim() === "")) return;
        if (!tool.hasText && fragment.trim() !== "") tool.hasText = true;
        // Kiro's text pieces are deltas and are appended as they come, as OpenAI clients get
        // them, also when a piece repeats the start of the input.
        tool.args += fragment;
        if (tool.shimmed) return;
        if (tool.streamedIsArgs) {
          // Everything so far went out as it came: the piece is the next one (no comparison
          // with the input so far, which would cost its whole length on every piece).
          tool.streamed = tool.args;
          delta(tool.blockIndex, { type: "input_json_delta", partial_json: fragment });
        } else {
          streamArgs(tool, tool.args);
        }
      });
    },
    toolSnapshot(index, _id, json) {
      const tool = tools.get(index);
      if (!tool) return;
      schedule(index, () => {
        if (tool.closed) {
          if (json !== tool.canonical) lateInput(tool);
          return;
        }
        takeSnapshot(tool, json);
      });
    },
    toolStop(index) {
      const tool = tools.get(index);
      if (!tool) return;
      schedule(index, () => {
        if (tool.closed) return;
        if (open?.tool === tool) open = null;
        closeTool(tool);
        drain();
      });
    },
    toolFlush(index, _id, json) {
      const tool = tools.get(index);
      if (!tool) return;
      schedule(index, () => {
        if (tool.closed) {
          if (json !== tool.canonical) lateInput(tool);
          return;
        }
        takeSnapshot(tool, json);
      });
    },
    // A tool call without input gets `{}` when its block closes (finalArgs).
    toolEmpty() {},
    finish() {
      finishing = true;
      drain();
      // Held `<invoke>` text joins an open text block, as in openai-to-claude.ts.
      releaseHeldText();
      closeOpen();
      // Tool calls written as `<invoke>` text, the ones openai-to-claude.ts hands on, with their
      // input as input_json_delta like every other tool call.
      for (const call of xmlToolCalls) {
        const index = nextIndex++;
        send({
          type: "content_block_start",
          index,
          content_block: {
            type: "tool_use",
            id: call.id,
            name: normalizeToolName(call.name, declared),
            input: {},
          },
        });
        const json = JSON.stringify(call.args ?? {});
        if (json !== "{}") delta(index, { type: "input_json_delta", partial_json: json });
        send({ type: "content_block_stop", index });
      }
      // An answer cut by a token limit (Kiro's, or the client's max_tokens) or refused says so
      // also when it holds tool calls, as the Messages API does: the last tool call may be
      // incomplete and must not run. (OpenAI chunks keep "tool_calls" for these.)
      // A full context window is Anthropic's own stop reason, which Claude Code reads.
      const kiroReason = kiroContextWindowStop(state.stopReason)
        ? "model_context_window_exceeded"
        : kiroFinishReason(state.stopReason);
      const finishReason =
        kiroReason === "length" ||
        kiroReason === "content_filter" ||
        kiroReason === "model_context_window_exceeded"
          ? kiroReason
          : xmlToolCalls.length > 0
            ? "tool_calls"
            : kiroAnswerFinishReason(state);
      for (const event of claudeFinalEvents({
        finishReason,
        stopSequence:
          finishReason === "stop" && !state.hasToolCalls && typeof state.stopSequence === "string"
            ? state.stopSequence
            : undefined,
        stopDetails: finishReason === "content_filter" ? state.refusalDetails : undefined,
        usage: state.usage ? withInputEstimate(claudeUsageFromOpenAI(state.usage)) : undefined,
      })) {
        // The thinking part of the output, for the logs only (the Messages API has no such
        // field): read and dropped by kiroToClaudeResponse, never sent to the client.
        const reasoningTokens =
          Number(state.usage?.completion_tokens_details?.reasoning_tokens) || 0;
        send(
          event.type === "message_delta" && (inputEstimated || reasoningTokens > 0)
            ? {
                ...event,
                ...(inputEstimated && { _inputEstimated: true }),
                ...(reasoningTokens > 0 && { _reasoningTokens: reasoningTokens }),
              }
            : event
        );
      }
    },
    dropAttempt() {
      // The refused attempt showed only thinking: its block ends here without a signature (the
      // reader never sent it), and the next attempt's blocks follow in the same message. A
      // block without a signature is not sent back to Kiro (kiroTurns.ts).
      closeOpen();
      delete held._leadingWhitespace;
      invoke._xmlInvokeBuffer = "";
      markup.dsml = "";
      markup.dots = "";
    },
    error(error: KiroStreamError) {
      // Anthropic's error event; `status` and `code` are for kiroToClaudeResponse (the client
      // stream gets stream.ts's own error event).
      send({
        type: "error",
        error: { type: error.type, message: error.message },
        status: error.status,
        code: error.code,
      });
    },
  };
}

/**
 * The SSE answer for a refusal with no output (Kiro's CONTENT_FILTERED, when no fallback model
 * answers): a message that stops with `refusal` and Anthropic's `stop_details`.
 */
export function kiroClaudeRefusalAnswer(model: string, stopDetails: JsonRecord): string {
  const events: JsonRecord[] = [
    {
      type: "message_start",
      message: {
        id: newClaudeMessageId(),
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_input_tokens: null,
          cache_read_input_tokens: null,
        },
      },
    },
    ...claudeFinalEvents({ finishReason: "content_filter", stopDetails }),
  ];
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

const ANTHROPIC_STREAM_EVENTS = new Set([
  "message_start",
  "content_block_start",
  "content_block_delta",
  "content_block_stop",
  "message_delta",
  "message_stop",
  "ping",
  "error",
]);

/**
 * Is this the executor's Anthropic answer (createClaudeAnswerWriter), not OpenAI chunks (the
 * path through the OpenAI format)? Remembered on `state` for the rest of the stream.
 */
export function isKiroAnthropicAnswer(chunk: unknown, state): boolean {
  if (state?.kiroAnthropicAnswer === true) return true;
  const type = (chunk as JsonRecord | null)?.type;
  if (typeof type === "string" && ANTHROPIC_STREAM_EVENTS.has(type)) {
    if (state && typeof state === "object") state.kiroAnthropicAnswer = true;
    return true;
  }
  return false;
}

/** What an event of the Anthropic answer is, for stream.ts's tool-latency figures. */
export function kiroAnthropicActivity(chunk: unknown): "tool" | "tool_finish" | "reasoning" | null {
  const event = chunk as JsonRecord | null;
  if (!event || typeof event !== "object") return null;
  const delta = event.delta as JsonRecord | undefined;
  if (event.type === "content_block_start") {
    return (event.content_block as JsonRecord | undefined)?.type === "tool_use" ? "tool" : null;
  }
  if (event.type === "content_block_delta") {
    if (delta?.type === "input_json_delta") return "tool";
    if (delta?.type === "thinking_delta") return "reasoning";
    return null;
  }
  if (event.type === "message_delta" && delta?.stop_reason === "tool_use") return "tool_finish";
  return null;
}

/** The OpenAI finish reason of an Anthropic stop reason, as the stream pipeline keeps it. */
const FINISH_REASON_OF_STOP: Record<string, string> = {
  end_turn: "stop",
  stop_sequence: "stop",
  max_tokens: "length",
  tool_use: "tool_calls",
  refusal: "content_filter",
};

/** The registered Kiro -> Claude response translator (see the file header). */
export function kiroToClaudeResponse(chunk, state) {
  if (!chunk || typeof chunk !== "object") return null;
  switch (chunk.type) {
    case "message_start": {
      const message = (chunk.message || {}) as JsonRecord;
      state.messageStartSent = true;

      state.messageId = message.id;
      state.model = message.model;
      const estimated =
        typeof state.estimatedInputTokens === "number" && state.estimatedInputTokens > 0
          ? state.estimatedInputTokens
          : 0;
      return [
        {
          ...chunk,
          message: {
            ...message,
            usage: { ...((message.usage as JsonRecord) || {}), input_tokens: estimated },
          },
        },
      ];
    }
    case "content_block_start": {
      const block = chunk.content_block as JsonRecord | undefined;
      if (block?.type !== "tool_use") return [chunk];
      // Long tool names were hash-truncated for Kiro (sanitizeKiroTools): the client gets the
      // name it sent.
      const raw = String(block.name ?? "");
      const name = state.toolNameMap instanceof Map ? state.toolNameMap.get(raw) || raw : raw;
      state.toolCalls?.set?.(chunk.index, { id: block.id, name, blockIndex: chunk.index });
      return [name === raw ? chunk : { ...chunk, content_block: { ...block, name } }];
    }
    case "message_delta": {
      const stopReason = (chunk.delta as JsonRecord | undefined)?.stop_reason;
      state.claudeFinishEmitted = true;
      state.finishReason = FINISH_REASON_OF_STOP[String(stopReason)] || "stop";
      // The answer's usage as the logs keep it (none when Kiro reported none: stream.ts then
      // estimates it from the length, as before).
      // An input the writer estimated (Kiro reported none): this pipeline's own estimate, the one
      // message_start carries, so the end says the same; the mark never reaches the client.
      const { _inputEstimated, _reasoningTokens, ...event } = chunk;
      const pipelineEstimate = Number(state.estimatedInputTokens) || 0;
      const out =
        _inputEstimated === true && pipelineEstimate > 0
          ? { ...event, usage: { ...event.usage, input_tokens: pipelineEstimate } }
          : event;
      // The thinking tokens go into the logged usage (usage history, call log), not to the client.
      const reasoningTokens = Number(_reasoningTokens) || 0;
      state.usage = hasValidUsage(out.usage)
        ? { ...out.usage, ...(reasoningTokens > 0 && { reasoning_tokens: reasoningTokens }) }
        : null;
      return [out];
    }
    case "error": {
      const error = (chunk.error || {}) as JsonRecord;
      const status = Number(chunk.status);
      // stream.ts ends the client stream with this error in Anthropic's shape (inband), never
      // with a normal finish.
      state.upstreamError = {
        status: status >= 400 && status <= 599 ? status : 502,
        type: typeof error.type === "string" ? error.type : "api_error",
        code: typeof chunk.code === "string" ? chunk.code : "kiro_stream_error",
        message: typeof error.message === "string" ? error.message : "Kiro stopped the answer",
        inband: true,
      };
      return null;
    }
    default:
      return [chunk];
  }
}

/**
 * A Kiro Message's usage as the request logs keep it, in Kiro's own count (the prompt with its
 * cached part), the same record the path through the OpenAI format logged. Empty when Kiro
 * reported nothing.
 */
export function kiroLoggedUsage(message: unknown): JsonRecord {
  const usage = ((message as JsonRecord | null)?.usage || {}) as Record<string, number | null>;
  const input = Number(usage.input_tokens) || 0;
  const output = Number(usage.output_tokens) || 0;
  const cached =
    (Number(usage.cache_read_input_tokens) || 0) + (Number(usage.cache_creation_input_tokens) || 0);
  if (input + output + cached <= 0) return {};
  return { usage: { prompt_tokens: input + cached, completion_tokens: output } };
}

/**
 * The non-streaming answer: the Message the executor's events build, as the Anthropic SDK's
 * stream reader builds it. Null when the events are not the executor's Anthropic answer, or
 * when the answer failed (an error event: the caller reports the error).
 */
export function assembleKiroClaudeMessage(sse: string): JsonRecord | null {
  let message: JsonRecord | null = null;
  const content: JsonRecord[] = [];
  const inputJson = new Map<number, string>();
  let failed = false;
  for (const line of sse.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    let event: JsonRecord;
    try {
      event = JSON.parse(line.slice(6));
    } catch {
      continue;
    }
    switch (event.type) {
      case "message_start":
        message = { ...(event.message as JsonRecord), content };
        break;
      case "content_block_start":
        content[event.index as number] = { ...(event.content_block as JsonRecord) };
        break;
      case "content_block_delta": {
        const index = event.index as number;
        const block = content[index];
        const d = (event.delta || {}) as JsonRecord;
        if (!block) break;
        if (d.type === "text_delta") block.text = `${block.text ?? ""}${d.text}`;
        else if (d.type === "thinking_delta")
          block.thinking = `${block.thinking ?? ""}${d.thinking}`;
        else if (d.type === "signature_delta") block.signature = d.signature;
        else if (d.type === "input_json_delta") {
          inputJson.set(index, `${inputJson.get(index) ?? ""}${d.partial_json}`);
        }
        break;
      }
      case "content_block_stop": {
        const index = event.index as number;
        const json = inputJson.get(index);
        if (content[index]?.type === "tool_use" && json) {
          try {
            content[index].input = JSON.parse(json);
          } catch {
            content[index].input = {};
          }
        }
        break;
      }
      case "message_delta":
        if (message) {
          const d = (event.delta || {}) as JsonRecord;
          message.stop_reason = d.stop_reason ?? null;
          message.stop_sequence = d.stop_sequence ?? null;
          if ("stop_details" in d) message.stop_details = d.stop_details;
          message.usage = {
            ...((message.usage as JsonRecord) || {}),
            ...(event.usage as JsonRecord),
          };
        }
        break;
      case "error":
        failed = true;
        break;
    }
  }
  if (!message || failed) return null;
  return message;
}

register(FORMATS.KIRO, FORMATS.CLAUDE, null, kiroToClaudeResponse);
