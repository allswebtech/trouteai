import { register } from "../registry.ts";
import { claudeCacheFields } from "../../utils/cacheReport.ts";
import { mergeCacheCreationFields } from "../../utils/cacheWriteUsage.ts";
import { FORMATS } from "../formats.ts";
import { CLAUDE_OAUTH_TOOL_PREFIX } from "../request/openai-to-claude.ts";
import {
  applyToolCallShimToBuffer,
  findToolCallSchema,
  hasToolCallShim,
} from "../helpers/toolCallShim.ts";
import { appendToolCallArgumentDelta } from "../../utils/toolCallArguments.ts";
import {
  containsOrMayEndWithThinkOpenTag,
  flushThinkBuffer,
  initThinkState,
  processStreamingThinkDelta,
} from "../../utils/thinkTagParser.ts";
import { appendedArgumentText } from "../helpers/toolArgumentTail.ts";
import { cacheCreationInPrompt } from "../helpers/usageCacheWrite.ts";
import { randomUUID } from "node:crypto";
import { convertFinishReason, toClaudeMessageId } from "../../utils/finishReason.ts";
import {
  isInternalReasoningPlaceholder,
  stripInternalReasoningPlaceholder,
} from "../../utils/reasoningPlaceholder.ts";
import { extractXmlInvokeBlocks, type XmlToolCall } from "../helpers/xmlToolCalls.ts";
import {
  declaredToolNames,
  restoreClaudeToolName,
  type DeclaredToolNames,
} from "../helpers/claudeToolName.ts";
import { sanitizeToolId } from "../helpers/schemaCoercion.ts";
import { splitMarkdownBoundary } from "../helpers/markdownBoundary.ts";
import { hasDsmlToolCalls, parseDsmlToolCalls } from "../../utils/dsmlToolCalls.ts";
import { needsDotsParsing, parseDotsToolCalls } from "../../utils/dotsToolCalls.ts";
import {
  createDirectivePreambleStripper,
  createSystemPreambleStripper,
} from "../../utils/directivePreambleStripper.ts";
import {
  buildClaudeWebSearchBlockEvents,
  toClaudeWebSearchResults,
} from "../helpers/claudeServerWebSearch.ts";

export { extractXmlInvokeBlocks, type XmlToolCall };

/**
 * Whether a name is one of the request's tools (`state.toolSchemas`), for the JSON-shaped
 * textual tool calls of extractXmlInvokeBlocks: a call to a tool the request does not have is
 * prose (an example the model wrote), not a call. Undefined when the request declares no tools,
 * so only `<invoke>` is read and prose such as `TOOL_CALL Read: {` is never held back.
 */
export function declaredToolCheck(state): ((name: string) => boolean) | undefined {
  const declared = declaredToolNames(state.toolSchemas);
  if (!declared) return undefined;
  return (name) => declared.exact.has(name) || declared.byLower.has(name.toLowerCase());
}

/**
 * The client's name of a tool a textual tool call names: the spelling the request declared when
 * `declared` is given (null: the request declared none, so the Claude Code spelling of a known
 * tool, see restoreClaudeToolName). A caller that does not pass `declared` gets the name as it
 * came: it cannot tell "read" declared by OpenCode from "Read" declared by Claude Code. It no
 * longer turns "Read" into "read": that broke every such call for Claude Code.
 */
export function normalizeToolName(name: string, declared?: DeclaredToolNames | null): string {
  if (declared === undefined) return name;
  return restoreClaudeToolName(name, declared);
}

/**
 * An OpenAI usage object as the Messages API's: `input_tokens` without the cached part, and the
 * cache figures in whatever shape the upstream reported them (null when it reported none).
 */
export function claudeUsageFromOpenAI(usage: Record<string, unknown>): Record<string, unknown> {
  // Several OpenAI-compatible upstreams report the Responses names (input_tokens /
  // output_tokens) instead of prompt_tokens / completion_tokens.
  const hasPromptTokens = typeof usage.prompt_tokens === "number";
  const promptTokens = hasPromptTokens
    ? (usage.prompt_tokens as number)
    : typeof usage.input_tokens === "number"
      ? usage.input_tokens
      : 0;
  const outputTokens =
    typeof usage.completion_tokens === "number"
      ? usage.completion_tokens
      : typeof usage.output_tokens === "number"
        ? usage.output_tokens
        : 0;
  const cacheFields = claudeCacheFields(usage);
  const cacheReadTokens = cacheFields.cache_read_input_tokens ?? 0;
  const cacheCreateTokens = cacheFields.cache_creation_input_tokens ?? 0;
  // input_tokens = prompt_tokens - cached_tokens - cache_creation_tokens, because OpenAI's
  // prompt_tokens (and the Responses input_tokens) count every prompt-side token. An
  // Anthropic-named usage (input_tokens with cache_read_input_tokens / cache_creation_input_tokens
  // beside it) already leaves the cache out of input_tokens, so nothing is taken off twice. A
  // usage that says the write is outside prompt_tokens (one made from a Claude answer) keeps it in.
  const anthropicNamed =
    !hasPromptTokens &&
    (typeof usage.cache_read_input_tokens === "number" ||
      typeof usage.cache_creation_input_tokens === "number");
  const writeInPrompt = cacheCreationInPrompt(usage);
  const inputTokens = anthropicNamed
    ? promptTokens
    : Math.max(0, promptTokens - cacheReadTokens - (writeInPrompt ? cacheCreateTokens : 0));
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    ...cacheFields,
  };
}

/**
 * The Claude usage kept on the stream state: claudeUsageFromOpenAI, the cache-write tiers
 * (5 minutes and 1 hour) merged with the earlier snapshot, and the reasoning count. The
 * reasoning count is for accounting only (it is already inside output_tokens) and never reaches
 * the client (toClaudeClientUsage).
 */
function trackedClaudeUsage(previous: unknown, usage: Record<string, unknown>) {
  const next: Record<string, unknown> = {
    ...mergeCacheCreationFields(previous, usage),
    ...claudeUsageFromOpenAI(usage),
  };
  const reasoning =
    (usage.completion_tokens_details as { reasoning_tokens?: unknown } | undefined)
      ?.reasoning_tokens ??
    (usage.output_tokens_details as { reasoning_tokens?: unknown } | undefined)?.reasoning_tokens ??
    usage.reasoning_tokens;
  if (typeof reasoning === "number" && reasoning > 0) next.reasoning_tokens = reasoning;
  return next;
}

/** Client-facing Claude usage: the accounting-only reasoning_tokens is not part of it. */
function toClaudeClientUsage(usage) {
  if (!usage || typeof usage !== "object") return usage;
  if (usage.reasoning_tokens === undefined) return usage;
  const { reasoning_tokens: _accountingOnly, ...clientUsage } = usage;
  return clientUsage;
}

// The reasoning an upstream sends in a field of its own: reasoning_content (GLM, DeepSeek, ...),
// the `reasoning` alias, or reasoning_details[] (StepFun, OpenRouter).
function readNativeReasoning(delta): unknown {
  let reasoning = delta?.reasoning_content || delta?.reasoning;
  if (!reasoning && Array.isArray(delta?.reasoning_details)) {
    const parts: string[] = [];
    for (const detail of delta.reasoning_details) {
      if (detail && typeof detail === "object") {
        const text = detail.text || detail.content;
        if (typeof text === "string" && text) parts.push(text);
      }
    }
    if (parts.length > 0) reasoning = parts.join("");
  }
  return reasoning;
}

type PendingToolCall = { id: string; name: string; args: Record<string, unknown> };

/**
 * Dots Studio `<dots_function_call>` blocks out of a text delta; an unfinished block waits in
 * `state._dotsHoldback` for the next chunk.
 */
function extractDotsToolCalls(
  state: { _dotsHoldback?: string; clientTools?: unknown },
  text: string
): { content: string; toolCalls: PendingToolCall[] } {
  const pending = state._dotsHoldback;
  state._dotsHoldback = undefined;
  const input = pending ? pending + text : text;
  if (!needsDotsParsing(input)) return { content: input, toolCalls: [] };
  const result = parseDotsToolCalls(input, {
    tools: Array.isArray(state.clientTools) ? state.clientTools : [],
  });
  if (result.holdback) state._dotsHoldback = result.holdback;
  return {
    content: result.content,
    toolCalls: result.toolCalls.map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      args: JSON.parse(tc.function.arguments) as Record<string, string>,
    })),
  };
}

/**
 * DeepSeek's DSML tool calls (`<｜DSML｜...>` markup) out of a text delta; a partial opener at the
 * end waits in `state._dsmlHoldback`, so the marker never shows as text.
 */
function extractDsmlToolCalls(
  state: { _dsmlHoldback?: string },
  text: string
): { content: string; toolCalls: PendingToolCall[] } {
  const pending = state._dsmlHoldback;
  state._dsmlHoldback = undefined;
  const input = pending ? pending + text : text;
  if (!hasDsmlToolCalls(input)) return { content: input, toolCalls: [] };
  const result = parseDsmlToolCalls(input);
  if (result.holdback) state._dsmlHoldback = result.holdback;
  return {
    content: result.content,
    toolCalls: result.toolCalls.map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      args: JSON.parse(tc.function.arguments) as Record<string, string>,
    })),
  };
}

/**
 * The web searches a native Responses upstream ran (gathered on this state by translateResponse)
 * as Anthropic server_tool_use + web_search_tool_result pairs, once, at the finish: the
 * citations come with or after the answer text. A call's own sources first, else the message's
 * citations. Nothing for any other upstream.
 */
function emitResponsesWebSearch(state, results) {
  const evidence = state._responsesWebSearchEvidence;
  if (!evidence || typeof evidence !== "object" || !Array.isArray(evidence.calls)) return;
  state._responsesWebSearchEvidence = null;
  const citations = Array.isArray(evidence.citations) ? evidence.citations : [];
  for (const call of evidence.calls) {
    const items = Array.isArray(call.items) && call.items.length > 0 ? call.items : citations;
    const { events, nextIndex } = buildClaudeWebSearchBlockEvents({
      query: call.query || "",
      results: toClaudeWebSearchResults(items),
      startIndex: state.nextBlockIndex,
      // A stable id from the upstream call's id.
      toolUseId: `srvtoolu_${call.id}`,
    });
    results.push(...events);
    state.nextBlockIndex = nextIndex;
  }
}

/**
 * Whitespace that comes before a text block has begun (the blank line after the reasoning, or
 * before a tool call) waits for real text: a text block of only whitespace is refused by the
 * Claude API when the client sends it back, and it would end the thinking block early. Returns
 * the text to write now ("" while it waits); `held._leadingWhitespace` keeps what waits.
 */
export function takeTextAfterLeadingWhitespace(
  held: { _leadingWhitespace?: string },
  text: string,
  textBlockOpen: boolean,
  invokeHeld: boolean
): string {
  if (text && !textBlockOpen && !invokeHeld && text.trim() === "") {
    held._leadingWhitespace = (held._leadingWhitespace || "") + text;
    return "";
  }
  if (text && held._leadingWhitespace) {
    const out = held._leadingWhitespace + text;
    held._leadingWhitespace = "";
    return out;
  }
  return text;
}

// Helper: stop thinking block if started
function stopThinkingBlock(state, results) {
  if (!state.thinkingBlockStarted) return;
  results.push({
    type: "content_block_stop",
    index: state.thinkingBlockIndex,
  });
  state.thinkingBlockStarted = false;
}

// Helper: flush any buffered Markdown boundary text before closing a text block
function flushMarkdownBuffer(state, results) {
  const buffered = state._markdownBuffer;
  state._markdownCodeSpanRun = 0;
  state._markdownTrailingBackslash = false;
  state._markdownFenceRun = 0;
  state._markdownFenceOpening = false;
  state._markdownFenceClosingRun = 0;
  state._markdownLineIndent = 0;
  if (!buffered) return;
  state._markdownBuffer = "";
  if (!state.textBlockStarted) {
    state.textBlockIndex = state.nextBlockIndex++;
    state.textBlockStarted = true;
    state.textBlockClosed = false;
    results.push({
      type: "content_block_start",
      index: state.textBlockIndex,
      content_block: { type: "text", text: "" },
    });
  }
  if (!state.textBlockClosed) {
    results.push({
      type: "content_block_delta",
      index: state.textBlockIndex,
      delta: { type: "text_delta", text: buffered },
    });
  }
}

// Helper: stop text block if started
function stopTextBlock(state, results) {
  flushMarkdownBuffer(state, results);
  if (!state.textBlockStarted || state.textBlockClosed) return;
  state.textBlockClosed = true;
  results.push({
    type: "content_block_stop",
    index: state.textBlockIndex,
  });
  state.textBlockStarted = false;
}

// What the textual tool-call readers hold back (an `<invoke>` block or a cut opener, a DSML or
// Dots opener), taken out of the state, oldest first: the DSML reader runs first and the
// `<invoke>` reader last, so the last one's hold came before the others'.
function takeHeldToolText(state): string {
  const held =
    (state._xmlInvokeBuffer || "") + (state._dotsHoldback ?? "") + (state._dsmlHoldback ?? "");
  state._xmlInvokeBuffer = "";
  state._dsmlHoldback = undefined;
  state._dotsHoldback = undefined;
  return held;
}

// Text held back while a construct was still open (an undecided preamble, an `<invoke>` block, a
// DSML or Dots opener): no later chunk can complete it, so it was prose and goes out as text.
// The held Markdown token goes first: it is text that came before what the readers hold.
function releaseHeldText(state, results) {
  flushMarkdownBuffer(state, results);
  const held =
    (state._directiveStripper?.flush?.() ?? "") +
    (state._systemPreambleStripper?.flush?.() ?? "") +
    takeHeldToolText(state);
  if (held) appendTextDelta(state, results, held);
}

// Text into the open text block, or a new one.
function appendTextDelta(state, results, text: string) {
  if (!state.textBlockStarted || state.textBlockClosed) {
    state.textBlockIndex = state.nextBlockIndex++;
    state.textBlockStarted = true;
    state.textBlockClosed = false;
    results.push({
      type: "content_block_start",
      index: state.textBlockIndex,
      content_block: { type: "text", text: "" },
    });
  }
  results.push({
    type: "content_block_delta",
    index: state.textBlockIndex,
    delta: { type: "text_delta", text },
  });
}

// Reasoning into the open, unsigned thinking block, or a new one.
function appendThinkingDelta(state, results, thinking: string) {
  if (state.thinkingBlockStarted && state.thinkingBlockSigned) stopThinkingBlock(state, results);
  if (!state.thinkingBlockStarted) {
    stopTextBlock(state, results);
    state.thinkingBlockIndex = state.nextBlockIndex++;
    state.thinkingBlockStarted = true;
    state.thinkingBlockSigned = false;
    results.push({
      type: "content_block_start",
      index: state.thinkingBlockIndex,
      content_block: { type: "thinking", thinking: "", signature: "" },
    });
  }
  results.push({
    type: "content_block_delta",
    index: state.thinkingBlockIndex,
    delta: { type: "thinking_delta", thinking },
  });
}

export const EARLY_EOF_MESSAGE = "The upstream stream ended before the answer was complete.";

/**
 * A stream that ended after message_start without any finish_reason is a cut-off answer, not
 * a finished one. Release the held text, close the open blocks, and mark the failure in-band
 * so the stream ends with an Anthropic `error` event (never a made-up end_turn: a coding agent
 * would end its turn on half an answer). Returns the closing events, or null.
 */
export function flushTruncatedClaudeStream(state) {
  if (!state?.messageStartSent || state.claudeFinishEmitted || state.upstreamError) return null;
  state.claudeFinishEmitted = true;
  const results = [];
  // What the inline <think> split still holds (a tag cut in half, or reasoning not yet passed on)
  // would otherwise be lost: it goes out as what it was read as so far.
  const ctx = state.thinkState;
  const thinkTail = ctx?.enabled && ctx.active ? flushThinkBuffer(ctx) : null;
  if (thinkTail?.reasoningDelta) appendThinkingDelta(state, results, thinkTail.reasoningDelta);
  stopThinkingBlock(state, results);
  releaseHeldText(state, results);
  if (thinkTail?.contentDelta) {
    const text = takeTextAfterLeadingWhitespace(
      state,
      thinkTail.contentDelta,
      !!state.textBlockStarted && !state.textBlockClosed,
      false
    );
    if (text) appendTextDelta(state, results, text);
  }
  stopTextBlock(state, results);
  for (const [, toolInfo] of state.toolCalls || []) {
    if (!toolInfo.startEmitted || typeof toolInfo.blockIndex !== "number") continue;
    results.push({ type: "content_block_stop", index: toolInfo.blockIndex });
  }
  state.upstreamError = {
    status: 502,
    type: "api_error",
    code: "stream_early_eof",
    message: EARLY_EOF_MESSAGE,
    inband: true,
  };
  return results;
}

// ── Tool-call keying ──────────────────────────────────────────────────────
// OpenAI streams key tool-call fragments by `index`, make `id` optional, and some providers
// reuse an index for a second call. A NEW call on an occupied key gets a fresh key of its own
// and the upstream key is remapped to it, so the later fragments of that call follow it.
function isDistinctToolCall(existing, tc, incomingName: string): boolean {
  // A call registered without an id takes the first real id instead.
  if (tc.id) return Boolean(existing.upstreamId) && tc.id !== existing.upstreamId;
  return Boolean(
    incomingName && existing.name && incomingName !== existing.name && existing.argBuffer
  );
}

function resolveToolCallKey(state, key: number | string, tc, incomingName: string) {
  if (!(state._toolKeyRemap instanceof Map)) state._toolKeyRemap = new Map();
  const mapped = state._toolKeyRemap.get(key) ?? key;
  const existing = state.toolCalls.get(mapped);
  if (!existing || !isDistinctToolCall(existing, tc, incomingName)) return mapped;
  state._toolKeySeq = (typeof state._toolKeySeq === "number" ? state._toolKeySeq : 0) + 1;
  const fresh = `reused:${state._toolKeySeq}`;
  state._toolKeyRemap.set(key, fresh);
  return fresh;
}

function createToolCallEntry(state, tc, incomingName: string) {
  return {
    // A call without an id still needs a tool_use id; a real id that arrives before the block
    // opens replaces it.
    id: tc.id ? sanitizeToolId(tc.id) : `toolu_${randomUUID().replace(/-/g, "")}`,
    upstreamId: tc.id || "",
    syntheticId: !tc.id,
    name: incomingName,
    blockIndex: undefined,
    // Shimmed tools buffer their raw args and emit a single corrected
    // input_json_delta at content_block_stop time (see finish handler).
    shimmed: incomingName
      ? hasToolCallShim(incomingName, findToolCallSchema(incomingName, state.toolSchemas))
      : false,
    argBuffer: "",
    startEmitted: false,
    // Arguments came before any id or name: they wait until the call is known.
    awaitingIdentity: !tc.id && !incomingName,
  };
}

function adoptToolCallIdentity(state, toolInfo, tc, incomingName: string): void {
  if (tc.id && !toolInfo.startEmitted && (toolInfo.syntheticId || !toolInfo.id)) {
    toolInfo.id = sanitizeToolId(tc.id);
    toolInfo.upstreamId = tc.id;
    toolInfo.syntheticId = false;
  }
  if (incomingName && !toolInfo.startEmitted && !toolInfo.name) {
    toolInfo.name = incomingName;
    toolInfo.shimmed = hasToolCallShim(
      incomingName,
      findToolCallSchema(incomingName, state.toolSchemas)
    );
  }
  if (tc.id || incomingName) toolInfo.awaitingIdentity = false;
}

function ensureToolBlockIndex(state, toolInfo, results): void {
  if (typeof toolInfo.blockIndex === "number") return;
  stopThinkingBlock(state, results);
  // A cut opener the readers hold ("Running the TES" + "T") is text of this block: a structured
  // call means no later chunk completes it, so it goes out before the text block closes. The
  // preamble strippers are not flushed here: they keep working on the text after the call.
  flushMarkdownBuffer(state, results);
  const held = takeHeldToolText(state);
  if (held) appendTextDelta(state, results, held);
  stopTextBlock(state, results);
  toolInfo.blockIndex = state.nextBlockIndex++;
}

// content_block_start, then the arguments that came before the block opened (shimmed tools send
// their corrected arguments at stop time instead).
function emitToolUseStart(state, toolInfo, results): void {
  ensureToolBlockIndex(state, toolInfo, results);
  toolInfo.startEmitted = true;
  results.push({
    type: "content_block_start",
    index: toolInfo.blockIndex,
    content_block: { type: "tool_use", id: toolInfo.id, name: toolInfo.name || "", input: {} },
  });
  if (toolInfo.argBuffer && !toolInfo.shimmed) {
    results.push({
      type: "content_block_delta",
      index: toolInfo.blockIndex,
      delta: { type: "input_json_delta", partial_json: toolInfo.argBuffer },
    });
  }
}

// Convert OpenAI stream chunk to Claude format
/**
 * Claude models on Kiro send every tool call as structured frames (toolUseEvent, also as the real
 * service did in every measured answer), never as text, and their tool input is Claude's own. So
 * for them an `<invoke>` block in the text is prose and stays text (it is neither turned into a
 * tool call nor held back. Kiro's other models (DeepSeek, MiniMax, GLM, Qwen, GPT) keep that
 * reading, as every other provider does. (The Read tool's input check, toolCallShim.ts, stays for
 * every model: it holds only that tool's input and rewrites only values Claude Code refuses.)
 */
export function structuredToolCallsOnly(provider: unknown, model: unknown): boolean {
  return (
    (provider === "kiro" || provider === "amazon-q") &&
    /(^|\/)claude-/i.test(typeof model === "string" ? model : "")
  );
}

// Split reasoning that an OpenAI-compatible upstream inlines in `content` as <think>...</think>
// (DeepSeek-R1 mirrors, QwQ, MiniMax on OpenAI-format tiers) so a Claude client gets a thinking
// block instead of raw markup in the text. Only on routes shouldParseTextualReasoningTags allows
// (via initThinkState): parsing every provider's text would cut replies that mention a literal
// <think>. A tag split across chunks is held until it can be decided, and what is still held is
// flushed with the finish chunk. Null when the route is not allowed or no tag was seen yet.
function splitInlineThinkContent(
  content: unknown,
  state,
  model: unknown,
  finishing: boolean
): { content: string; reasoning: string } | null {
  if (!state.thinkState) {
    if (typeof content !== "string" || !content) return null;
    state.thinkState = initThinkState(
      true,
      state.provider,
      typeof model === "string" ? model : undefined
    );
  }
  const ctx = state.thinkState;
  if (!ctx.enabled) return null;

  let nextContent = "";
  let reasoning = "";
  if (typeof content === "string" && content) {
    if (ctx.active || containsOrMayEndWithThinkOpenTag(content)) {
      ctx.active = true;
      const { reasoningDelta, contentDelta } = processStreamingThinkDelta(content, ctx);
      reasoning += reasoningDelta || "";
      nextContent += contentDelta || "";
    } else {
      nextContent = content;
    }
  }
  if (finishing && ctx.active) {
    const { reasoningDelta, contentDelta } = flushThinkBuffer(ctx);
    reasoning += reasoningDelta || "";
    nextContent += contentDelta || "";
  }
  if (!ctx.active) return null;
  return { content: nextContent, reasoning };
}

export function openaiToClaudeResponse(chunk, state) {
  // Flush: emit the deferred final events if a trailing usage chunk never came.
  if (!chunk) {
    if (state.awaitingClaudeFinish && !state.claudeFinalSent) {
      const results = [];
      emitClaudeFinal(state, results);
      return results;
    }
    return null;
  }

  // Usage from any chunk, also the usage-only chunk (choices: []) many upstreams send last.
  if (chunk.usage && typeof chunk.usage === "object") {
    state.usage = trackedClaudeUsage(state.usage, chunk.usage);
  }

  // Usage-only chunk (stream_options.include_usage) arrives after finish_reason.
  if (!chunk.choices?.[0]) {
    if (state.awaitingClaudeFinish && !state.claudeFinalSent && state.usage) {
      const results = [];
      emitClaudeFinal(state, results);
      return results;
    }
    return null;
  }

  const results = [];
  const choice = chunk.choices[0];
  const delta = choice.delta;

  // First chunk - ALWAYS send message_start first
  if (!state.messageStartSent) {
    state.messageStartSent = true;
    state.messageId = chunk.id?.replace("chatcmpl-", "") || `msg_${Date.now()}`;
    if (!state.messageId || state.messageId === "chat" || state.messageId.length < 8) {
      state.messageId =
        chunk.extend_fields?.requestId || chunk.extend_fields?.traceId || `msg_${Date.now()}`;
    }
    state.messageId = toClaudeMessageId(state.messageId);
    state.model = chunk.model || "unknown";
    state.nextBlockIndex = 0;
    state._pendingXmlToolCalls = [];
    state._dsmlHoldback = undefined;
    state._xmlInvokeBuffer = "";
    state._dotsHoldback = undefined;
    state._markdownBuffer = "";
    state._markdownCodeSpanRun = 0;
    state._markdownTrailingBackslash = false;
    state._markdownFenceRun = 0;
    state._markdownFenceOpening = false;
    state._markdownFenceClosingRun = 0;
    state._markdownLineIndent = 0;
    results.push({
      type: "message_start",
      message: {
        id: state.messageId,
        type: "message",
        role: "assistant",
        model: state.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          // An estimate of the request (set by the stream pipeline); the real count follows in
          // message_delta, as the Messages API sends the input count up front.
          input_tokens:
            typeof state.estimatedInputTokens === "number" && state.estimatedInputTokens > 0
              ? state.estimatedInputTokens
              : 0,
          output_tokens: 0,
          // Nothing is known about the cache yet; the final usage carries it (null when the
          // upstream reports none), so no 0 is claimed here.
          cache_creation_input_tokens: null,
          cache_read_input_tokens: null,
        },
      },
    });
  }

  // Inline <think>...</think> in content (allowed textual-reasoning routes only), first, so its
  // reasoning goes through the thinking branch below and only the answer reaches the text path.
  const inlineThink = splitInlineThinkContent(
    delta?.content,
    state,
    chunk?.model || state.model,
    Boolean(choice.finish_reason) && !state.claudeFinishEmitted
  );
  const content = inlineThink ? inlineThink.content : delta?.content;

  // Reasoning (thinking) - GLM, DeepSeek, etc., in its own field or inline.
  let reasoningContent = readNativeReasoning(delta);
  if (inlineThink?.reasoning) {
    reasoningContent =
      (typeof reasoningContent === "string" ? reasoningContent : "") + inlineThink.reasoning;
  }
  if (
    typeof reasoningContent === "string" &&
    reasoningContent !== "" &&
    !isInternalReasoningPlaceholder(reasoningContent)
  ) {
    // The thinking block goes out unless the client turned thinking off (requestedThinking
    // false); a caller that never says (undefined) keeps getting it. The text is gathered either
    // way, so an answer of only reasoning still ends with a text block (see the finish).
    if (state.requestedThinking !== false) appendThinkingDelta(state, results, reasoningContent);
    state._reasoningAccum = (state._reasoningAccum || "") + reasoningContent;
  }

  // Refusal text is literal output, never input for the textual tool-call readers.
  if (typeof delta?.refusal === "string" && delta.refusal) {
    stopThinkingBlock(state, results);
    appendTextDelta(state, results, delta.refusal);
  }

  // The signature that closes a thinking block (Kiro's reasoningContentEvent {signature}).
  // Anthropic streams it as the last delta of the block; the client sends it back with the
  // block on the next turn.
  const reasoningSignature = delta?.reasoning_signature;
  if (typeof reasoningSignature === "string" && reasoningSignature !== "") {
    if (!state.thinkingBlockStarted) {
      stopTextBlock(state, results);
      state.thinkingBlockIndex = state.nextBlockIndex++;
      state.thinkingBlockStarted = true;
      results.push({
        type: "content_block_start",
        index: state.thinkingBlockIndex,
        content_block: { type: "thinking", thinking: "", signature: "" },
      });
    }
    state.thinkingBlockSigned = true;
    results.push({
      type: "content_block_delta",
      index: state.thinkingBlockIndex,
      delta: { type: "signature_delta", signature: reasoningSignature },
    });
  }

  // Kiro asked again after an attempt that showed only thinking (a refusal or a failure): that
  // attempt's thinking block ends here without a signature (executors/kiro/openaiAnswer.ts).
  // Whitespace that attempt left waiting for text goes with it.
  if (delta?.reasoning_block_end === true) {
    stopThinkingBlock(state, results);
    state._leadingWhitespace = "";
  }

  // Redacted thinking (Kiro's reasoningContentEvent {redactedContent}): a block of its own,
  // whole in content_block_start, which the client sends back unchanged.
  const reasoningRedacted = delta?.reasoning_redacted;
  if (typeof reasoningRedacted === "string" && reasoningRedacted !== "") {
    stopThinkingBlock(state, results);
    stopTextBlock(state, results);
    const index = state.nextBlockIndex++;
    results.push({
      type: "content_block_start",
      index,
      content_block: { type: "redacted_thinking", data: reasoningRedacted },
    });
    results.push({ type: "content_block_stop", index });
  }

  // Handle regular content — strip the internal reasoning placeholder if
  // the model echoed it through ordinary content. Only the content
  // block emission is skipped when nothing meaningful remains; the chunk
  // may still carry tool_calls / finish_reason below, which must still run.
  if (content) {
    const strippedContent = takeTextAfterLeadingWhitespace(
      state,
      stripInternalReasoningPlaceholder(content),
      !!state.textBlockStarted,
      !!state._xmlInvokeBuffer
    );
    if (strippedContent) {
      // Some models (DeepSeek-V4) repeat the TROUTEAI_SYSTEM_INSTRUCTION_APPEND directive at the
      // start of their answer: when it is set, a leading copy is dropped. With
      // TROUTEAI_STRIP_SYSTEM_PREAMBLE=1 (opt-in: it reads English prose, so it could cut a real
      // section) a leading echo of the system prompt is dropped as well.
      const directive = process.env.TROUTEAI_SYSTEM_INSTRUCTION_APPEND?.trim();
      if (directive) {
        state._directiveStripper ??= createDirectivePreambleStripper(directive);
      }
      if (process.env.TROUTEAI_STRIP_SYSTEM_PREAMBLE === "1") {
        state._systemPreambleStripper ??= createSystemPreambleStripper();
      }
      let scrubbedContent = state._directiveStripper
        ? state._directiveStripper(strippedContent)
        : strippedContent;
      if (state._systemPreambleStripper) {
        scrubbedContent = state._systemPreambleStripper(scrubbedContent);
      }
      if (scrubbedContent) stopThinkingBlock(state, results);

      // A Markdown boundary token held back by the previous chunk goes in front again.
      const bufferedPrefix = state._markdownBuffer || "";
      state._markdownBuffer = "";

      // Textual tool calls some models write instead of JSON tool_calls: DSML, Dots and
      // <invoke> blocks. Claude models on Kiro send every call as a structured frame, so for
      // them such text is prose and stays text.
      let cleaned = bufferedPrefix + scrubbedContent;
      const textToolCalls: PendingToolCall[] = [];
      if (!structuredToolCallsOnly(state.provider, chunk.model || state.model)) {
        const dsml = extractDsmlToolCalls(state, scrubbedContent);
        const dots = extractDotsToolCalls(state, dsml.content);
        // The held Markdown token comes before this chunk and is never part of a tool call:
        // it goes in front of what the reader returns, after the reader's own hold of the last
        // chunk (as on the Gemini path).
        const xml = extractXmlInvokeBlocks(dots.content, state, declaredToolCheck(state));
        cleaned = bufferedPrefix + xml.cleaned;
        textToolCalls.push(...xml.toolCalls, ...dsml.toolCalls, ...dots.toolCalls);
      }

      // They are sent with the finish, after the other blocks.
      if (textToolCalls.length > 0) {
        stopTextBlock(state, results);
        state._pendingXmlToolCalls.push(...textToolCalls);
      }

      // A trailing Markdown boundary token that is not complete yet waits for the next chunk.
      const {
        emit: textToEmit,
        hold: textToHold,
        backtickRun,
        trailingBackslash,
        fenceRun,
        fenceOpening,
        fenceClosingRun,
        lineIndent,
      } = splitMarkdownBoundary(
        cleaned,
        state._markdownCodeSpanRun || 0,
        state._markdownTrailingBackslash === true,
        state._markdownFenceRun || 0,
        state._markdownFenceOpening === true,
        state._markdownFenceClosingRun || 0,
        state._markdownLineIndent || 0
      );
      state._markdownBuffer = textToHold;
      state._markdownCodeSpanRun = backtickRun || 0;
      state._markdownTrailingBackslash = trailingBackslash === true;
      state._markdownFenceRun = fenceRun || 0;
      state._markdownFenceOpening = fenceOpening === true;
      state._markdownFenceClosingRun = fenceClosingRun || 0;
      state._markdownLineIndent = lineIndent || 0;

      if (textToEmit) appendTextDelta(state, results, textToEmit);
    }
  }

  // Tool calls
  if (delta?.tool_calls) {
    for (const tc of delta.tool_calls) {
      // Key by index; when upstream omits it, tell parallel calls apart by id.
      let idx: number | string;
      if (Number.isInteger(tc.index)) {
        idx = tc.index;
      } else if (
        tc.id &&
        state._lastNoIndexKey !== undefined &&
        state.toolCalls.get(state._lastNoIndexKey)?.upstreamId &&
        state.toolCalls.get(state._lastNoIndexKey).upstreamId !== tc.id
      ) {
        idx = `id:${tc.id}`;
      } else if (state._lastNoIndexKey !== undefined) {
        idx = state._lastNoIndexKey;
      } else {
        idx = tc.id ? `id:${tc.id}` : 0;
      }
      if (!Number.isInteger(tc.index)) state._lastNoIndexKey = idx;

      // Strip the Claude OAuth prefix from an incoming tool name (if any), and give it the
      // spelling the request declared ("bash" back as "Bash").
      const incomingName = (() => {
        let n = tc.function?.name || "";
        if (n.startsWith(CLAUDE_OAUTH_TOOL_PREFIX)) n = n.slice(CLAUDE_OAUTH_TOOL_PREFIX.length);
        return restoreClaudeToolName(
          n,
          declaredToolNames(state.toolSchemas),
          state.toolNameMap instanceof Map ? state.toolNameMap : null
        );
      })();
      idx = resolveToolCallKey(state, idx, tc, incomingName);

      // Register on the first fragment that carries an id, a name or arguments (the id is
      // optional in the OpenAI schema). Some upstreams (GLM 5.2) stream the id and the name in
      // separate chunks; Claude cannot patch a content_block_start once sent, so the start
      // waits for the name.
      if (!state.toolCalls.has(idx) && (tc.id || incomingName || tc.function?.arguments)) {
        state.toolCalls.set(idx, createToolCallEntry(state, tc, incomingName));
      }

      const toolInfo = state.toolCalls.get(idx);
      if (toolInfo) {
        // Capture a late-arriving id or name (streamed after the initial chunk).
        adoptToolCallIdentity(state, toolInfo, tc, incomingName);
        if (!toolInfo.awaitingIdentity) ensureToolBlockIndex(state, toolInfo, results);

        // Emit content_block_start once we have a name. If arguments arrive before
        // any name was ever seen, start the block anyway with the (empty) name so
        // the input_json_delta stays well-formed.
        if (
          !toolInfo.startEmitted &&
          !toolInfo.awaitingIdentity &&
          (toolInfo.name || tc.function?.arguments != null || toolInfo.argBuffer)
        ) {
          emitToolUseStart(state, toolInfo, results);
        }
      }

      if (tc.function?.arguments && toolInfo) {
        // Always buffer the raw stream so shimmed tools can re-emit a corrected JSON at stop
        // time. The kept arguments count against the stream's retained-memory budget.
        const existingArgs = toolInfo.argBuffer || "";
        const nextArgs = appendToolCallArgumentDelta(existingArgs, tc.function.arguments, state);
        // Taken from the short fragment: a slice of the grown buffer keeps all of it alive.
        const deltaStr = appendedArgumentText(tc.function.arguments, existingArgs.length, nextArgs);
        toolInfo.argBuffer = nextArgs;

        // Held until the block opens, or (shimmed) one corrective delta at finish. The
        // arguments go out as they came: the client assembles the partial_json fragments.
        if (!toolInfo.startEmitted || toolInfo.shimmed || !deltaStr) continue;
        results.push({
          type: "content_block_delta",
          index: toolInfo.blockIndex,
          delta: { type: "input_json_delta", partial_json: deltaStr },
        });
      }
    }
  }

  // Finish — guard against duplicate finish_reason chunks (common with OpenAI-compatible models).
  // Use a dedicated `claudeFinishEmitted` flag rather than `state.finishReason`: in the
  // Responses→Claude hub path the shared `state` object is also written by the
  // openai-responses→openai translator, which sets `state.finishReason` on
  // `response.completed` BEFORE this openai→claude step runs. Reusing `finishReason` as the
  // guard therefore misfired and silently dropped the terminal message_delta/message_stop
  // for Responses→Claude streams.
  if (choice.finish_reason && !state.claudeFinishEmitted) {
    state.claudeFinishEmitted = true;
    stopThinkingBlock(state, results);
    releaseHeldText(state, results);

    // An answer of only reasoning for a client that turned thinking off: the reasoning goes out
    // as text, since Claude Code's compaction reads its summary from a text block and calls a
    // thinking-only answer empty. Not when the answer has tool calls (that would put the
    // reasoning into the transcript of every agent turn), and not when thinking went out.
    if (
      !state.textBlockStarted &&
      state._reasoningAccum &&
      state.requestedThinking === false &&
      !(state.toolCalls instanceof Map && state.toolCalls.size > 0) &&
      (state._pendingXmlToolCalls || []).length === 0
    ) {
      appendTextDelta(state, results, state._reasoningAccum);
    }
    stopTextBlock(state, results);

    // The web-search block pairs take the next indices, ahead of message_delta.
    emitResponsesWebSearch(state, results);

    for (const [, toolInfo] of state.toolCalls) {
      // A tool call whose name/args never arrived (only an id chunk was seen)
      // still has a reserved block index but no content_block_start. Emit it now
      // so the terminal content_block_stop is not orphaned (edge case).
      if (!toolInfo.startEmitted) emitToolUseStart(state, toolInfo, results);

      // For shimmed tools, emit one corrective input_json_delta with the fully patched JSON
      // before closing the block. A refusal does not release the held arguments: the block
      // closes empty.
      if (toolInfo.shimmed && choice.finish_reason !== "content_filter") {
        const patched = applyToolCallShimToBuffer(
          toolInfo.name,
          toolInfo.argBuffer || "",
          findToolCallSchema(toolInfo.name, state.toolSchemas)
        );
        results.push({
          type: "content_block_delta",
          index: toolInfo.blockIndex,
          delta: { type: "input_json_delta", partial_json: patched },
        });
      }

      results.push({
        type: "content_block_stop",
        index: toolInfo.blockIndex,
      });
    }

    // Tool calls read from the text (<invoke>, DSML, Dots).
    const textToolCalls = state._pendingXmlToolCalls || [];
    for (const tc of textToolCalls) {
      const blockIndex = state.nextBlockIndex++;
      results.push({
        type: "content_block_start",
        index: blockIndex,
        content_block: {
          type: "tool_use",
          id: tc.id,
          name: normalizeToolName(tc.name, declaredToolNames(state.toolSchemas)),
          input: tc.args,
        },
      });
      results.push({
        type: "content_block_stop",
        index: blockIndex,
      });
    }

    // Some OpenAI-compatible upstreams end a turn that called tools with finish_reason "stop";
    // a Claude client ends its agent loop unless stop_reason is "tool_use".
    const hasEmittedToolCalls =
      textToolCalls.length > 0 || (state.toolCalls instanceof Map && state.toolCalls.size > 0);
    const overrideFinishReason =
      hasEmittedToolCalls && convertFinishReason(choice.finish_reason) === "end_turn"
        ? "tool_calls"
        : choice.finish_reason;

    // Mark finish for later usage injection in stream.js
    state.finishReason = overrideFinishReason;
    if (typeof choice.stop_sequence === "string" && overrideFinishReason === "stop") {
      state.stopSequence = choice.stop_sequence;
    }
    if (
      overrideFinishReason === "content_filter" &&
      choice.stop_details &&
      typeof choice.stop_details === "object"
    ) {
      state.stopDetails = choice.stop_details;
    }

    // Real usage often arrives in a later usage-only chunk; wait for it (or the flush).
    if (state.usage) {
      emitClaudeFinal(state, results);
    } else {
      state.awaitingClaudeFinish = true;
    }
  }

  return results.length > 0 ? results : null;
}

/**
 * The answer's `message_delta` and `message_stop`: the stop reason of an OpenAI finish reason
 * (a stop sequence when one ended it), Anthropic's `stop_details` on a refusal, and the usage
 * (zeros when none came; stream.ts fills in an estimate then).
 */
export function claudeFinalEvents(final: {
  finishReason: unknown;
  stopSequence?: unknown;
  stopDetails?: unknown;
  usage?: unknown;
}): Array<Record<string, unknown>> {
  const stopReason =
    typeof final.stopSequence === "string"
      ? "stop_sequence"
      : convertFinishReason(final.finishReason);
  // Anthropic: `stop_details` is an object on a refusal (its category and explanation may be
  // null) and null for every other stop reason.
  const stopDetails =
    stopReason === "refusal"
      ? final.stopDetails || { type: "refusal", category: null, explanation: null }
      : null;
  return [
    {
      type: "message_delta",
      delta:
        typeof final.stopSequence === "string"
          ? { stop_reason: "stop_sequence", stop_sequence: final.stopSequence, stop_details: null }
          : { stop_reason: stopReason, stop_sequence: null, stop_details: stopDetails },
      usage: toClaudeClientUsage(final.usage) || { input_tokens: 0, output_tokens: 0 },
    },
    { type: "message_stop" },
  ];
}

// Emit message_delta + message_stop exactly once.
// Usage falls back to zeros; stream.ts fills in estimated usage when invalid.
function emitClaudeFinal(state, results) {
  if (state.claudeFinalSent) return;
  state.claudeFinalSent = true;
  state.awaitingClaudeFinish = false;
  results.push(
    ...claudeFinalEvents({
      finishReason: state.finishReason,
      stopSequence: state.stopSequence,
      stopDetails: state.stopDetails,
      usage: state.usage,
    })
  );
}

// Register
register(FORMATS.OPENAI, FORMATS.CLAUDE, undefined, openaiToClaudeResponse);
