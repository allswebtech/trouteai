// Claude helper functions for translator
import { DEFAULT_THINKING_CLAUDE_SIGNATURE } from "../../config/defaultThinkingSignature.ts";
import {
  buildToolCallCacheKey,
  lookupReasoning,
  recordReplay,
} from "../../services/reasoningCache.ts";
import { getModelTargetFormat } from "../../config/providerModels.ts";
import { NON_ANTHROPIC_THINKING_PLACEHOLDER } from "../../utils/reasoningPlaceholder.ts";
import { sanitizeToolId } from "./schemaCoercion.ts";
import { isRestoredClaudeThinkingBlock } from "../../services/claudeThinkingStore.ts";
import { getThinkingReplayOverride, type ThinkingReplayMode } from "./thinkingReplayMode.ts";
import { isRegisteredFeatureFlagEnabled } from "../../utils/registeredFeatureFlag.ts";
import { invalidRequestError } from "./claudeRequestParts.ts";

function isThinkingLike(block: ClaudeContentBlock | null | undefined): boolean {
  return block?.type === "thinking" || block?.type === "redacted_thinking";
}

function lastAssistantIndex(messages: ClaudeMessage[]): number {
  for (let k = messages.length - 1; k >= 0; k--) {
    if (messages[k]?.role === "assistant") return k;
  }
  return -1;
}

function dropClearThinkingEdits(body: ClaudeRequestBody): void {
  const cm = body.context_management as { edits?: Array<{ type?: unknown }> } | undefined;
  if (!cm || !Array.isArray(cm.edits)) return;
  const edits = cm.edits.filter((e) => !String(e?.type || "").startsWith("clear_thinking"));
  if (edits.length) body.context_management = { ...cm, edits };
  else delete body.context_management;
}

export function disableManualThinkingWithoutFinalBlock(body: ClaudeRequestBody): void {
  const messages = body.messages;
  if (!Array.isArray(messages) || body.thinking?.type !== "enabled") return;
  if (messages[messages.length - 1]?.role !== "user") return;
  const content = messages[lastAssistantIndex(messages)]?.content;
  const blocks = Array.isArray(content) ? content : [];
  const hasToolUse = blocks.some((b) => b?.type === "tool_use");
  if (!hasToolUse || blocks.some(isThinkingLike)) return;
  delete body.thinking;
  dropClearThinkingEdits(body);
}

export { NON_ANTHROPIC_THINKING_PLACEHOLDER } from "../../utils/reasoningPlaceholder.ts";

// MiniMax exposes a Claude-compatible endpoint but rejects Anthropic's extended
// `output_config` parameter (used to steer reasoning effort and structured output)
// with a generic 400 "invalid params" response. Strip the entire field before
// dispatching Claude-shape requests to these providers. Anthropic Claude and
// other Claude-compatible upstreams that do accept it are unaffected.
const CLAUDE_FORMAT_PROVIDERS_WITHOUT_OUTPUT_CONFIG = new Set<string>(["minimax", "minimax-cn"]);

// Placeholder thinking text used as last-resort fallback when:
//   - Target upstream is a non-Anthropic Claude-shape provider
//     (kimi-coding, glmt, zai, …) that rejects redacted_thinking blobs
//   - Client (e.g. Capy) sent only redacted_thinking on replay
//   - reasoningCache has no entry for the corresponding tool_use.id
// Must be non-empty: kimi-coding treats empty `thinking.thinking` as
// `reasoning_content missing` and 400s.
type ClaudeContentBlock = {
  type?: string;
  text?: string;
  name?: string;
  tool_use_id?: string;
  cache_control?: unknown;
  signature?: string;
  thinking?: string;
  [key: string]: unknown;
};

type ClaudeMessage = {
  role?: string;
  content?: string | ClaudeContentBlock[];
  [key: string]: unknown;
};

type ClaudeTool = {
  name?: string;
  defer_loading?: boolean;
  cache_control?: unknown;
  [key: string]: unknown;
};

export type ClaudeRequestBody = {
  system?: Array<Record<string, unknown> & { cache_control?: unknown }>;
  messages?: ClaudeMessage[];
  tools?: ClaudeTool[];
  thinking?: Record<string, unknown> | null;
  [key: string]: unknown;
};

type KimiThinkingInput = {
  reasoning_effort?: unknown;
  thinking?: { effort?: unknown; type?: unknown } | null;
};

export function applyKimiCodingThinking(
  result: Record<string, unknown>,
  body: KimiThinkingInput
): void {
  if (!body.thinking && !body.reasoning_effort) return;
  const requestedEffort = String(
    body.reasoning_effort ?? body.thinking?.effort ?? "on"
  ).toLowerCase();
  const disabled = body.thinking?.type === "disabled" || ["off", "none"].includes(requestedEffort);
  result.thinking = { type: disabled ? "disabled" : "enabled" };
  if (!disabled && !["on", "auto"].includes(requestedEffort)) {
    const outputConfig =
      result.output_config && typeof result.output_config === "object"
        ? (result.output_config as Record<string, unknown>)
        : {};
    result.output_config = { ...outputConfig, effort: requestedEffort };
  }
}

// Only text/thinking/redacted_thinking blocks can be blank; every other typed
// block is real content.: media-only turns (image/document) must count.
// container_upload and newer block types must count too — an allowlist here
// silently deleted those turns (possibly leaving `messages: []`).
function isNonEmptyClaudeBlock(block: ClaudeContentBlock): boolean {
  switch (block?.type) {
    case "text":
      return typeof block.text === "string" && block.text.trim() !== "";
    case "thinking":
      return typeof block.thinking === "string" && block.thinking.trim() !== "";
    case "redacted_thinking":
      return typeof block.data === "string" && !!block.data.trim();
    default:
      return typeof block?.type === "string" && block.type.length > 0;
  }
}

// Check if message has valid non-empty content
export function hasValidContent(msg: ClaudeMessage): boolean {
  if (typeof msg.content === "string" && msg.content.trim()) return true;
  if (Array.isArray(msg.content)) {
    return msg.content.some(isNonEmptyClaudeBlock);
  }
  return false;
}

// Move tool_result blocks out of assistant messages into the preceding user
// turn. Anthropic 400s on tool_result inside assistant. Drop tool_results
// whose tool_use_id has not been emitted by an earlier assistant turn —
// keeping them just shifts the 400 to "unexpected tool_use_id".
export function splitMisplacedToolResults(messages: ClaudeMessage[]): ClaudeMessage[] {
  if (!Array.isArray(messages) || messages.length === 0) return messages;

  const out: ClaudeMessage[] = [];
  const seenToolUseIds = new Set<string>();

  const recordToolUseIds = (blocks: ClaudeContentBlock[]) => {
    for (const b of blocks) {
      if (b?.type === "tool_use" && typeof b.id === "string") {
        seenToolUseIds.add(b.id);
      }
    }
  };

  for (const msg of messages) {
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) {
      out.push(msg);
      continue;
    }

    const toolResults = msg.content.filter((b) => b?.type === "tool_result");
    if (toolResults.length === 0) {
      out.push(msg);
      recordToolUseIds(msg.content);
      continue;
    }

    const validToolResults = toolResults.filter(
      (b) => typeof b?.tool_use_id === "string" && seenToolUseIds.has(b.tool_use_id)
    );
    const remaining = msg.content.filter((b) => b?.type !== "tool_result");

    if (validToolResults.length > 0) {
      const prev = out[out.length - 1];
      if (prev && prev.role === "user" && Array.isArray(prev.content)) {
        out[out.length - 1] = { ...prev, content: [...prev.content, ...validToolResults] };
      } else {
        out.push({ role: "user", content: validToolResults });
      }
    }

    // Drop the assistant message entirely if only tool_result blocks remained.
    if (remaining.length > 0) {
      out.push({ ...msg, content: remaining });
      recordToolUseIds(remaining);
    }
  }

  return out;
}

// Fix tool_use/tool_result ordering for Claude API
// 1. Assistant message with tool_use: remove text AFTER tool_use (Claude doesn't allow)
// 2. Merge consecutive same-role messages
// 3. Reconcile tool_result blocks against the immediately previous tool_use message
export function fixToolUseOrdering(messages: ClaudeMessage[]): ClaudeMessage[] {
  if (messages.length === 0) return messages;
  if (
    messages.length === 1 &&
    !(
      Array.isArray(messages[0]?.content) &&
      messages[0].content.some((block) => block?.type === "tool_result")
    )
  ) {
    return messages;
  }

  // Pass 1: Fix assistant messages with tool_use - remove text after tool_use
  for (const msg of messages) {
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      const hasToolUse = msg.content.some((b) => b.type === "tool_use");
      if (hasToolUse) {
        // Keep only: thinking blocks + tool_use blocks (remove text blocks after tool_use)
        const newContent: ClaudeContentBlock[] = [];
        let foundToolUse = false;

        for (const block of msg.content) {
          if (block.type === "tool_use") {
            foundToolUse = true;
            newContent.push(block);
          } else if (block.type === "thinking" || block.type === "redacted_thinking") {
            newContent.push(block);
          } else if (!foundToolUse) {
            // Keep text blocks BEFORE tool_use
            newContent.push(block);
          }
          // Skip text blocks AFTER tool_use
        }

        msg.content = newContent;
      }
    }
  }

  // Pass 2: Merge consecutive same-role messages
  const merged: ClaudeMessage[] = [];

  for (const msg of messages) {
    const last = merged[merged.length - 1];

    if (last && last.role === msg.role) {
      // Merge content arrays
      const lastContent = Array.isArray(last.content)
        ? last.content
        : [{ type: "text", text: last.content }];
      const msgContent = Array.isArray(msg.content)
        ? msg.content
        : [{ type: "text", text: msg.content }];

      // Put tool_result first, then other content
      const toolResults = [
        ...lastContent.filter((b) => b.type === "tool_result"),
        ...msgContent.filter((b) => b.type === "tool_result"),
      ];
      const otherContent = [
        ...lastContent.filter((b) => b.type !== "tool_result"),
        ...msgContent.filter((b) => b.type !== "tool_result"),
      ];

      last.content = [...toolResults, ...otherContent];
    } else {
      // Ensure content is array
      const content = Array.isArray(msg.content)
        ? msg.content
        : [{ type: "text", text: msg.content }];
      merged.push({ role: msg.role, content: [...content] });
    }
  }

  reconcileToolResults(merged);

  return merged;
}

const TOOL_RESULT_CONTENT_AS_USER = new Set(["text", "image", "document"]);

/**
 * A tool_result that answers no call of the turn right before it, as user content: a line that
 * says what it is, then what the tool returned (text, images, documents), so the context is kept
 * instead of being lost or sent as a reference Claude refuses.
 */
export function unpairedResultAsUserContent(block: ClaudeContentBlock): ClaudeContentBlock[] {
  const id = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
  const head =
    `[A tool result${id ? ` (${id})` : ""}${block.is_error === true ? ", which failed" : ""}` +
    "; it does not answer a tool call of the turn before it]";
  const content = block.content;
  let out: ClaudeContentBlock[];
  if (Array.isArray(content) && content.length > 0) {
    const kept = content.filter(
      (c) =>
        c &&
        typeof c === "object" &&
        TOOL_RESULT_CONTENT_AS_USER.has(c.type) &&
        (c.type !== "text" || (typeof c.text === "string" && c.text.trim() !== ""))
    );
    out = [{ type: "text", text: head }, ...kept];
  } else {
    const text = typeof content === "string" ? content : "";
    out = [{ type: "text", text: text ? `${head}\n${text}` : head }];
  }
  // A cache marker the client put on the result stays at the same place in the prompt.
  if (block.cache_control !== undefined) {
    const last = out.length - 1;
    out[last] = { ...out[last], cache_control: block.cache_control };
  }
  return out;
}

/**
 * Claude takes a tool_result only for a tool_use of the assistant message right before it, one
 * result per call, and the results before any other block of the user turn. A compacted or
 * cross-model history can keep a result whose call is gone or sits in an earlier turn, repeat
 * one, or leave a call of the last turn unanswered; any of these is a 400 on every later
 * request. A user turn that is already valid is not touched (its bytes, and the prompt cache,
 * stay as they are). Otherwise: the paired results keep their order, an unanswered call gets an
 * empty result, and an unpaired or repeated result becomes user text after them.
 */
function reconcileToolResults(messages: ClaudeMessage[]): void {
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg?.role !== "user" || !Array.isArray(msg.content)) continue;
    const previous = messages[i - 1];
    const callIds: string[] = [];
    if (previous?.role === "assistant" && Array.isArray(previous.content)) {
      for (const block of previous.content) {
        if (block?.type === "tool_use" && typeof block.id === "string" && block.id) {
          if (!callIds.includes(block.id)) callIds.push(block.id);
        }
      }
    }
    if (callIds.length === 0 && !msg.content.some((block) => block?.type === "tool_result")) {
      continue;
    }

    const valid = new Set(callIds);
    const answered = new Set<string>();
    let needsRepair = false;
    let sawOther = false;
    for (const block of msg.content) {
      if (block?.type !== "tool_result") {
        sawOther = true;
        continue;
      }
      const id = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
      if (sawOther || !valid.has(id) || answered.has(id)) needsRepair = true;
      else answered.add(id);
    }
    if (!needsRepair && answered.size === callIds.length) continue;

    const paired: ClaudeContentBlock[] = [];
    const other: ClaudeContentBlock[] = [];
    const used = new Set<string>();
    for (const block of msg.content) {
      if (block?.type !== "tool_result") {
        other.push(block);
        continue;
      }
      const id = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
      if (valid.has(id) && !used.has(id)) {
        used.add(id);
        paired.push(block);
      } else {
        other.push(...unpairedResultAsUserContent(block));
      }
    }
    for (const id of callIds) {
      if (!used.has(id)) paired.push({ type: "tool_result", tool_use_id: id, content: "" });
    }
    msg.content = [...paired, ...other];
  }
}

function ensureMessageContentArray(msg: ClaudeMessage): ClaudeContentBlock[] {
  if (Array.isArray(msg?.content)) return msg.content;
  if (typeof msg?.content === "string" && msg.content.trim()) {
    msg.content = [{ type: "text", text: msg.content }];
    return msg.content;
  }
  return [];
}

const MAX_CACHE_CONTROL_BLOCKS = 4;

/**
 * Anthropic rejects `cache_control` nested INSIDE `tool_result.content[]` blocks
 * ("cache_control may not be specified within 'tool_result.content'. Instead,
 * place it directly on 'tool_result'"). The nesting only ever appears when a
 * client (or a prior non-Anthropic leg of a combo) sent markers inside the tool
 * result payload — never valid for any Anthropic model — so hoist the first
 * inner marker onto the `tool_result` block itself and strip the rest.
 */
export function hoistToolResultCacheControl(body: ClaudeRequestBody): number {
  let hoisted = 0;
  if (!Array.isArray(body?.messages)) return hoisted;
  for (const msg of body.messages) {
    if (!msg || !Array.isArray(msg.content)) continue;
    let content: ClaudeContentBlock[] | null = null;
    msg.content.forEach((block, index) => {
      if (!block || block.type !== "tool_result" || !Array.isArray(block.content)) return;
      const inner = block.content as unknown[];
      const marked = (value: unknown) =>
        !!value && typeof value === "object" && "cache_control" in value;
      if (!inner.some(marked)) return;
      let hoistedValue: { type: string; ttl?: string } | undefined;
      const cleaned = inner.map((part) => {
        if (!marked(part)) return part;
        const { cache_control: innerMarker, ...rest } = part as Record<string, unknown>;
        if (innerMarker !== undefined) hoistedValue ??= normalizeCacheControl(innerMarker);
        return rest;
      });
      const next: ClaudeContentBlock = { ...block, content: cleaned };
      if (hoistedValue !== undefined && block.cache_control === undefined) {
        next.cache_control = hoistedValue;
        hoisted++;
      }
      content ??= [...(msg.content as ClaudeContentBlock[])];
      content[index] = next;
    });
    if (content) msg.content = content;
  }
  return hoisted;
}

function normalizeCacheControl(value: unknown): { type: string; ttl?: string } {
  if (value && typeof value === "object") {
    const v = value as { type?: unknown; ttl?: unknown };
    return {
      type: typeof v.type === "string" && v.type ? v.type : "ephemeral",
      ...(typeof v.ttl === "string" && v.ttl ? { ttl: v.ttl } : {}),
    };
  }
  return { type: "ephemeral" };
}

/**
 * Anthropic allows at most 4 `cache_control` blocks per request ("A maximum of
 * 4 blocks with cache_control may be provided"). Count markers across system
 * blocks, tools, and message content in request order and remove the EARLIEST
 * ones beyond the limit — later breakpoints sit deeper in the prefix and cache
 * more tokens, so the last 4 are the most valuable. Returns the number culled.
 */
export function enforceCacheControlBlockLimit(
  body: ClaudeRequestBody,
  limit = MAX_CACHE_CONTROL_BLOCKS
): number {
  const marked = markedCacheControlBlocks(body);
  if (marked.length <= limit) return 0;
  const toRemove = marked.length - limit;
  const drop = new Set(marked.slice(0, toRemove));
  const unmarked = <T>(list: T[]): T[] =>
    list.map((block) => {
      if (!drop.has(block as Record<string, unknown>)) return block;
      const { cache_control: _dropped, ...rest } = block as Record<string, unknown>;
      return rest as T;
    });
  if (Array.isArray(body.system)) body.system = unmarked(body.system);
  if (Array.isArray(body.tools)) body.tools = unmarked(body.tools);
  if (Array.isArray(body.messages)) {
    body.messages = body.messages.map((msg) =>
      Array.isArray(msg?.content) && msg.content.some((block) => drop.has(block))
        ? { ...msg, content: unmarked(msg.content) }
        : msg
    );
  }
  return toRemove;
}

/** Blocks that carry a cache_control marker, in request order (system, tools, messages). */
function markedCacheControlBlocks(body: ClaudeRequestBody): Array<Record<string, unknown>> {
  const marked: Array<Record<string, unknown>> = [];
  const push = (block: unknown) => {
    if (block && typeof block === "object" && (block as Record<string, unknown>).cache_control) {
      marked.push(block as Record<string, unknown>);
    }
  };
  if (Array.isArray(body?.system)) body.system.forEach(push);
  if (Array.isArray(body?.tools)) body.tools.forEach(push);
  if (Array.isArray(body?.messages)) {
    for (const msg of body.messages) {
      if (Array.isArray(msg?.content)) msg.content.forEach(push);
    }
  }
  return marked;
}

/**
 * A tool loop ends with the results of the last assistant turn's tool calls, after that
 * turn's breakpoint, so they are billed as fresh input. When the 4-marker budget has room,
 * mark the final user turn so the next request reads them from cache.
 */
function markFinalToolResults(body: ClaudeRequestBody, ttl?: string): void {
  const last = body.messages?.[body.messages.length - 1];
  if (last?.role !== "user" || !Array.isArray(last.content)) return;
  if (!last.content.some((block) => block.type === "tool_result")) return;
  if (last.content.some((block) => block.cache_control)) return;
  if (markedCacheControlBlocks(body).length >= MAX_CACHE_CONTROL_BLOCKS) return;
  markMessageCacheControl(last, ttl);
}

function markMessageCacheControl(msg: ClaudeMessage, ttl?: string): boolean {
  // Anthropic rejects a breakpoint on a thinking block, so mark the last block it accepts.
  return markLastCacheableBlock(
    ensureMessageContentArray(msg),
    ttl !== undefined ? { type: "ephemeral", ttl } : { type: "ephemeral" }
  );
}

/**
 * Build the cache marker TRouteAI adds when the client did not provide one.
 * Vertex defaults to five minutes when ttl is omitted; unlike 1h, that mode is
 * supported by every cache-capable Claude model on Vertex and has cheaper writes.
 */
export function createDefaultClaudeCacheControl(provider?: string | null): {
  type: string;
  ttl?: string;
} {
  return provider === "vertex" || provider === "vertex-partner"
    ? { type: "ephemeral" }
    : { type: "ephemeral", ttl: "1h" };
}

export const CLAUDE_CACHE_TAIL_TTL_1H_FLAG = "CLAUDE_CACHE_TAIL_TTL_1H";
/** The switch for a 1h TTL on the conversation tail (off unless set), beside the flag. */
export const CLAUDE_CACHE_TAIL_TTL_1H_ENV = "TROUTEAI_CLAUDE_CACHE_TAIL_TTL_1H";

/**
 * The cache marker for the conversation tail the gateway anchors (the second-to-last user turn,
 * the last assistant turn, the final tool results). By default the 5m TTL (no `ttl` field), so
 * cost and bytes stay as before. With the CLAUDE_CACHE_TAIL_TTL_1H flag on (or
 * TROUTEAI_CLAUDE_CACHE_TAIL_TTL_1H=true) the tail takes the 1h TTL that system and tools
 * already use, so a pause longer than five minutes does not rewrite the cached prefix; Vertex
 * keeps 5m. A 1h write costs 2x the input price instead of 1.25x, so a fast agent loop that
 * never waits five minutes pays more with it on. The tail comes after system and tools, so the
 * longer-TTL-first order Anthropic asks for holds either way.
 */
export function createClaudeTailCacheControl(provider?: string | null): {
  type: string;
  ttl?: string;
} {
  const flag = String(process.env[CLAUDE_CACHE_TAIL_TTL_1H_ENV] || "")
    .trim()
    .toLowerCase();
  const on =
    flag === "true" ||
    flag === "1" ||
    flag === "yes" ||
    isRegisteredFeatureFlagEnabled(CLAUDE_CACHE_TAIL_TTL_1H_FLAG);
  return on ? createDefaultClaudeCacheControl(provider) : { type: "ephemeral" };
}

/** True when the body carries at least one cache_control marker anywhere
 * (system blocks, message content blocks, or tools). Used to decide whether
 * preserve-mode has anything to preserve. */
function bodyHasAnyCacheControl(body: ClaudeRequestBody): boolean {
  if (Array.isArray(body.system)) {
    for (const block of body.system) {
      if (block && typeof block === "object" && block.cache_control) return true;
    }
  }
  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (!Array.isArray(msg?.content)) continue;
      for (const block of msg.content) {
        if (block && typeof block === "object" && block.cache_control) return true;
      }
    }
  }
  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) {
      if (tool && typeof tool === "object" && (tool as { cache_control?: unknown }).cache_control)
        return true;
    }
  }
  return false;
}

/** Marks the last block Anthropic accepts a breakpoint on, walking back from the
 * tail: it rejects `cache_control` on thinking, redacted_thinking and blank text
 * blocks, which would turn a working request into a 400. */
function markLastCacheableBlock(
  blocks: ClaudeContentBlock[],
  cacheControl: { type: string; ttl?: string }
): boolean {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (isThinkingLike(block) || !isNonEmptyClaudeBlock(block)) continue;
    // A copy: the caller's blocks can be shared with later combo targets.
    blocks[i] = { ...block, cache_control: { ...cacheControl } };
    return true;
  }
  return false;
}

/**
 * A copy of `blocks` whose last block Anthropic accepts a breakpoint on gets `cacheControl`
 * (it refuses one on thinking, redacted_thinking and blank text). Null when none qualifies.
 */
function withCacheMarkOnLastCacheable(
  blocks: unknown[],
  cacheControl: Record<string, unknown>
): unknown[] | null {
  const copy = blocks.slice() as ClaudeContentBlock[];
  return markLastCacheableBlock(copy, cacheControl as { type: string; ttl?: string })
    ? copy
    : null;
}

/**
 * Prompt-cache rescue for the pure Claude -> Claude passthrough. A client that sends no cache
 * marker at all (Cursor and other Anthropic-format clients) would otherwise reach Anthropic with
 * no breakpoint and pay the whole prefix again on every turn. Only such a body is changed: a
 * client that manages its own markers (Claude Code) is left exactly as sent. Placement follows
 * the translator heuristic: the last tool and the system tail with the provider's default TTL
 * (1 hour, 5 minutes on Vertex), the second-to-last user turn and the closest assistant turn
 * with a block to mark with the tail TTL (the newest user turn changes every time). The arrays
 * and blocks it marks are copies, so the caller's body (which a combo may send again to its
 * next step) is never changed. Returns whether it added anything.
 *
 * Providers: those that take TRouteAI-managed breakpoints (acceptsClaudeCacheBreakpoints). On an
 * API key the saving is real money: the marked prefix costs 2x once, then 0.1x of the input
 * price per later turn (0.05x on the newest models) instead of 1x, so a client that sends the
 * same prefix three times within the hour already pays less. Only a strictly one-shot request
 * whose prefix is long enough to cache pays once more for it. A connection's cache settings
 * (supportsPromptCaching false, cacheControlPassthrough "strip") turn this off.
 */
export function ensurePassthroughCacheBreakpoints(
  bodyInput: Record<string, unknown>,
  provider: string | null | undefined,
  override?: { supportsPromptCaching?: boolean; cacheControlPassthrough?: string } | null
): boolean {
  const body = bodyInput as ClaudeRequestBody;
  if (!body || typeof body !== "object" || !acceptsClaudeCacheBreakpoints(provider ?? null)) {
    return false;
  }
  if (override?.supportsPromptCaching === false || override?.cacheControlPassthrough === "strip") {
    return false;
  }
  if (bodyHasAnyCacheControl(body)) return false;
  let added = false;
  const longTtl = createDefaultClaudeCacheControl(provider);
  const shortTtl = createClaudeTailCacheControl(provider);

  if (Array.isArray(body.tools)) {
    for (let i = body.tools.length - 1; i >= 0; i--) {
      const tool = body.tools[i];
      if (!tool || typeof tool !== "object" || tool.defer_loading) continue;
      const tools = body.tools.slice();
      tools[i] = { ...tool, cache_control: { ...longTtl } };
      body.tools = tools;
      added = true;
      break;
    }
  }

  if (typeof body.system === "string" && (body.system as string).trim()) {
    body.system = [{ type: "text", text: body.system as string, cache_control: { ...longTtl } }];
    added = true;
  } else if (Array.isArray(body.system)) {
    const marked = withCacheMarkOnLastCacheable(body.system, longTtl);
    if (marked) {
      body.system = marked as typeof body.system;
      added = true;
    }
  }

  if (Array.isArray(body.messages)) {
    const messages = body.messages.slice();
    const markAt = (index: number): boolean => {
      const msg = messages[index];
      if (!msg || typeof msg !== "object") return false;
      const content =
        typeof msg.content === "string"
          ? msg.content.trim()
            ? [{ type: "text", text: msg.content }]
            : []
          : Array.isArray(msg.content)
            ? msg.content
            : [];
      const marked = withCacheMarkOnLastCacheable(content, shortTtl);
      if (!marked) return false;
      messages[index] = { ...msg, content: marked as ClaudeContentBlock[] };
      return true;
    };
    const userIndexes: number[] = [];
    messages.forEach((msg, index) => {
      if (msg?.role === "user") userIndexes.push(index);
    });
    let changed = false;
    if (userIndexes.length >= 2 && markAt(userIndexes[userIndexes.length - 2])) changed = true;
    // A thinking-only turn has nothing to mark, so take the closest earlier assistant turn.
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role !== "assistant") continue;
      if (markAt(i)) {
        changed = true;
        break;
      }
    }
    if (changed) {
      body.messages = messages;
      added = true;
    }
  }
  return added;
}

/** Providers whose Claude Messages upstream takes TRouteAI-managed cache breakpoints. */
function acceptsClaudeCacheBreakpoints(provider: string | null): boolean {
  return (
    provider === "claude" ||
    provider === "anthropic" ||
    provider === "vertex" ||
    provider === "vertex-partner" ||
    // DigitalOcean's native /v1/messages documents cache_control (5m / 1h).
    provider === "digitalocean" ||
    !!provider?.startsWith?.("anthropic-compatible-")
  );
}

// Prepare request for Claude format endpoints
// - Cleanup cache_control (unless preserveCacheControl=true for passthrough)
// - Filter empty messages
// - Add thinking block for Anthropic endpoint (provider === "claude")
// - Fix tool_use/tool_result ordering
/** A thinking block the service cannot have issued: no signature, or the old fixed blob. */
function isUnissuedThinking(block: ClaudeContentBlock | null | undefined): boolean {
  if (!block || typeof block !== "object") return false;
  const value =
    block.type === "redacted_thinking"
      ? block.data
      : block.type === "thinking"
        ? block.signature
        : undefined;
  if (block.type !== "thinking" && block.type !== "redacted_thinking") return false;
  return (
    typeof value !== "string" || value.length === 0 || value === DEFAULT_THINKING_CLAUDE_SIGNATURE
  );
}

/**
 * Drop every thinking block the service never issued, instead of replaying it with a made-up
 * signature (which the service either rejects or reads as someone else's reasoning). An
 * assistant turn left empty is removed. Adaptive thinking needs no block on earlier turns;
 * manual thinking needs one before the last tool call, so without it thinking is switched off
 * for this request.
 */
export function dropUnissuedThinking(body: ClaudeRequestBody): void {
  const messages = body.messages;
  if (!Array.isArray(messages)) return;
  for (let k = messages.length - 1; k >= 0; k--) {
    const msg = messages[k];
    if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    if (!msg.content.some(isUnissuedThinking)) continue;
    const kept = msg.content.filter((b) => !isUnissuedThinking(b));
    if (kept.length > 0) msg.content = kept;
    else messages.splice(k, 1);
  }
  disableManualThinkingWithoutFinalBlock(body);
}

/** Thinking that only Anthropic can read back: redacted, or carrying a signature. */
function isOpaqueThinking(block: ClaudeContentBlock | null | undefined): boolean {
  if (!block || typeof block !== "object") return false;
  return (
    block.type === "redacted_thinking" ||
    (block.type === "thinking" && typeof block.signature === "string" && block.signature !== "")
  );
}

/**
 * An Anthropic-compatible server can serve a model of another family (GLM, DeepSeek, ...)
 * through the Messages API. Signed or redacted thinking from an earlier Claude answer means
 * nothing to such a model and some of them reject it, so it is dropped there; an assistant turn
 * left empty is removed. Claude models behind such a server keep it (the id after the last
 * "/" starts with "claude-", or has ".claude-" as Bedrock-style ids do), and so does a node
 * whose thinking replay is declared (`thinkingReplay` in its model settings). Manual thinking
 * that is left without the block on its last tool-call turn is switched off.
 */
export function dropIncompatibleClaudeThinking(
  body: ClaudeRequestBody,
  provider: string | null,
  model: string | null,
  replayOverride?: ThinkingReplayMode | null
): void {
  if (!provider?.startsWith("anthropic-compatible-") || !model) return;
  const modelId = model.slice(model.lastIndexOf("/") + 1).trim();
  if (/(?:^|\.)claude-/i.test(modelId)) return;
  const override =
    replayOverride === undefined ? getThinkingReplayOverride(provider, model) : replayOverride;
  if (override !== null) return;
  const messages = body.messages;
  if (!Array.isArray(messages)) return;
  let changed = false;
  for (let k = messages.length - 1; k >= 0; k--) {
    const msg = messages[k];
    if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    if (!msg.content.some(isOpaqueThinking)) continue;
    changed = true;
    const kept = msg.content.filter((b) => !isOpaqueThinking(b));
    if (kept.length > 0) msg.content = kept;
    else messages.splice(k, 1);
  }
  if (changed) disableManualThinkingWithoutFinalBlock(body);
}

/** Trim the last text block; a tail text block that trims to empty is removed (repeat). */
function trimFinalTextBlocks(content: ClaudeContentBlock[]): ClaudeContentBlock[] {
  const blocks = [...content];
  let tail = blocks[blocks.length - 1];
  while (tail?.type === "text") {
    const text = typeof tail.text === "string" ? tail.text.trimEnd() : "";
    if (text) {
      if (text !== tail.text) blocks[blocks.length - 1] = { ...tail, text };
      break;
    }
    blocks.pop();
    tail = blocks[blocks.length - 1];
  }
  return blocks;
}

/**
 * Anthropic reads an assistant-last turn as a prefill and rejects it with 400 "final assistant
 * content cannot end with trailing whitespace". Client edits and compression can leave such a
 * tail. Only the final text is trimmed; a tail text block that trims to empty is removed, and a
 * turn left empty is dropped (unless it is the only message). A non-text tail (tool_use,
 * thinking) is left alone. The caller's message objects are not changed.
 */
export function normalizeClaudeFinalAssistantWhitespace(
  messages: ClaudeMessage[]
): ClaudeMessage[] {
  const last = Array.isArray(messages) ? messages[messages.length - 1] : undefined;
  if (!last || last.role !== "assistant") return messages;
  let content: string | ClaudeContentBlock[];
  let changed: boolean;
  if (typeof last.content === "string") {
    content = last.content.trimEnd();
    changed = content !== last.content;
  } else if (Array.isArray(last.content)) {
    content = trimFinalTextBlocks(last.content);
    changed =
      content.length !== last.content.length ||
      content.some((block, i) => block !== (last.content as ClaudeContentBlock[])[i]);
  } else {
    return messages;
  }
  if (!changed) return messages;
  const rest = messages.slice(0, -1);
  if (content.length === 0) return rest.length > 0 ? rest : messages;
  return [...rest, { ...last, content } as ClaudeMessage];
}

export function prepareClaudeRequest(
  body: ClaudeRequestBody,
  provider: string | null = null,
  preserveCacheControl = false,
  model: string | null = null,
  opts: { fallbackToHeuristicWhenNoMarkers?: boolean; reasoningCacheScope?: string | null } = {}
): ClaudeRequestBody {
  // 0. Strip Anthropic `output_config` for providers that reject it on their
  // Claude-compatible endpoints (MiniMax). Must run before any downstream
  // processing so the field never reaches translateRequest/the executor.
  if (provider && CLAUDE_FORMAT_PROVIDERS_WITHOUT_OUTPUT_CONFIG.has(provider)) {
    delete body.output_config;
  }

  // preserveCacheControl means "the client manages its own cache markers".
  // A body with NO cache_control anywhere has nothing to preserve — shipping
  // it untouched would mean zero prompt-cache breakpoints (every token billed
  // uncached on every turn). The translator path opts into falling back to the
  // standard heuristic in that case; the claude-code-compatible relay path
  // keeps its long-standing "never supplement missing markers" contract
  // and does not pass the flag.
  if (
    preserveCacheControl &&
    opts.fallbackToHeuristicWhenNoMarkers === true &&
    !bodyHasAnyCacheControl(body)
  ) {
    preserveCacheControl = false;
  }

  // 1. System: remove all cache_control, add only to the last block with the provider TTL
  // In passthrough mode, preserve existing cache_control markers
  const supportsPromptCaching = acceptsClaudeCacheBreakpoints(provider);
  const isKimiCoding = provider === "kimi-coding" || provider === "kimi-coding-apikey";

  // Non-Anthropic Claude-shape providers (kimi-coding, glmt, zai, …) cannot
  // validate the synthetic redacted_thinking.data blob — they're not Anthropic
  // and don't speak its signature scheme. They expect plain `thinking { text }`
  // blocks with the original reasoning text, or fail with:
  //   "thinking is enabled but reasoning_content is missing in assistant
  //    tool call message at index N"
  // We use the same allowlist as prompt-caching: only Anthropic-native
  // upstreams get redacted_thinking. Everything else gets plain thinking blocks
  // backed by reasoningCache (real text) or a placeholder (cache miss).
  // Mixed-format providers (e.g. opencode-go) may have some models targeting
  // Anthropic's Messages API (targetFormat=claude) and others targeting OpenAI.
  // When the specific model targets Claude format, it's hitting a real Anthropic
  // endpoint that validates signatures — so it needs redacted_thinking too.
  const modelTargetsClaude =
    !!provider && !!model && getModelTargetFormat(provider, model) === "claude";
  const supportsRedactedThinking = !isKimiCoding && (supportsPromptCaching || modelTargetsClaude);

  // Per-node thinking-replay declaration (modelCompatOverrides entry field
  // `thinkingReplay`) overrides the provider-prefix assumption:
  //   "none" → synthesize nothing & leave replayed thinking blocks untouched
  //   "text" → force the plain-text branch (upstream needs non-empty thinking text)
  const thinkingReplayOverride = getThinkingReplayOverride(provider, model);
  const redactedAllowed =
    supportsRedactedThinking &&
    thinkingReplayOverride !== "text" &&
    thinkingReplayOverride !== "none";

  const systemBlocks = body.system;
  if (systemBlocks && Array.isArray(systemBlocks) && !preserveCacheControl) {
    if (systemBlocks.some((block) => block == null)) {
      throw invalidRequestError("Invalid request: system holds a null entry.");
    }
    body.system = systemBlocks.map((block, i) => {
      const { cache_control, ...rest } = block;
      if (i === systemBlocks.length - 1 && supportsPromptCaching) {
        return { ...rest, cache_control: createDefaultClaudeCacheControl(provider) };
      }
      return rest;
    });
  }

  // 2. Messages: process in optimized passes
  if (body.messages && Array.isArray(body.messages)) {
    const len = body.messages.length;
    let filtered: ClaudeMessage[] = [];

    // Pass 1: remove cache_control + filter empty messages
    // In passthrough mode, preserve existing cache_control markers
    for (let i = 0; i < len; i++) {
      // The passes below write `content` on the message: a copy, as the caller's message objects
      // can be shared with later combo targets (blocks are copied where they are rewritten).
      const original = body.messages[i];
      const msg = original && typeof original === "object" ? { ...original } : original;
      if (Array.isArray(msg?.content) && msg.content.some((block) => block == null)) {
        throw invalidRequestError("Invalid request: a message's content holds a null entry.");
      }

      // Remove cache_control from content blocks (skip in passthrough mode). The blocks that
      // carry one are copied: the caller's blocks can be shared with later combo targets.
      if (
        Array.isArray(msg.content) &&
        !preserveCacheControl &&
        msg.content.some((block) => block.cache_control !== undefined)
      ) {
        msg.content = msg.content.map((block) => {
          if (block.cache_control === undefined) return block;
          const { cache_control: _cacheControl, ...rest } = block;
          return rest;
        });
      }

      // Keep final assistant even if empty, otherwise check valid content
      const isFinalAssistant = i === len - 1 && msg.role === "assistant";
      if (isFinalAssistant || hasValidContent(msg)) {
        filtered.push(msg);
      }
    }

    // Pass 1.4: Filter out tool_use blocks with empty names (causes Claude 400 error)
    // Apply to ALL roles (assistant tool_use + any user messages that may carry tool_use)
    // Also filter tool_result blocks with missing tool_use_id
    for (const msg of filtered) {
      if (Array.isArray(msg.content)) {
        if (
          msg.content.some((b) => b.type === "tool_use" && b.name && typeof b.name !== "string")
        ) {
          throw invalidRequestError("Invalid request: the name of a tool_use block is not text.");
        }
        msg.content = msg.content.filter(
          (block) => block.type !== "tool_use" || (block.name && block.name?.trim())
        );
        msg.content = msg.content.filter(
          (block) => block.type !== "tool_result" || block.tool_use_id
        );
        // Anthropic-shape upstreams enforce `^[a-zA-Z0-9_-]+$` on tool ids. Client
        // histories can carry ids with `.`/`:`/`#` (e.g. replayed from another
        // provider), which 400s as TOOL_SCHEMA_INVALID. Rewrite both sides with the
        // same function so tool_use/tool_result pairing survives — the later
        // ordering passes match on these ids. The rewritten block is a copy: the caller's
        // blocks are shared with later combo targets.
        msg.content = msg.content.map((block) => {
          if (block.type === "tool_use" && typeof block.id === "string" && block.id) {
            return { ...block, id: sanitizeToolId(block.id) };
          }
          if (
            block.type === "tool_result" &&
            typeof block.tool_use_id === "string" &&
            block.tool_use_id
          ) {
            return { ...block, tool_use_id: sanitizeToolId(block.tool_use_id) };
          }
          return block;
        });
      }
    }

    // Tools: for non-Anthropic providers (MiniMax and other Anthropic-compatible
    // Claude-shape endpoints) strip Anthropic-only built-in tools (e.g.
    // web_search_20250305) and normalize OpenAI-wire-shape tools to the
    // Anthropic-native shape — fold `function.{name,description,parameters}`
    // into top-level `{name, description, input_schema}` and drop the stray
    // `type` field. Without this MiniMax rejects with code 2013 ("invalid
    // tool type").
    if (Array.isArray(body.tools) && body.tools.some((tool) => tool == null)) {
      throw invalidRequestError("Invalid request: tools holds a null entry.");
    }
    if (body.tools && Array.isArray(body.tools) && provider !== "claude") {
      body.tools = body.tools
        .filter((tool) => !tool.type || tool.type === "function")
        .map((tool) => {
          const t = tool as ClaudeTool & {
            function?: { name?: string; description?: string; parameters?: unknown };
            type?: string;
          };
          if (t.function) {
            return {
              name: t.function.name,
              description: t.function.description,
              input_schema: t.function.parameters,
            } as ClaudeTool;
          }
          const { type: _type, ...rest } = t;
          return rest as ClaudeTool;
        });
    }

    // Also filter top-level tool declarations with empty names
    if (body.tools && Array.isArray(body.tools)) {
      if (body.tools.some((tool) => tool.name && typeof tool.name !== "string")) {
        throw invalidRequestError("Invalid request: the name of a tool is not text.");
      }
      body.tools = body.tools.filter((tool) => tool.name && tool.name?.trim());
    }

    // Pass 1.45: Move stray tool_result blocks out of assistant messages
    // before any ordering fix runs.
    filtered = splitMisplacedToolResults(filtered);

    // Pass 1.5: Fix tool_use/tool_result ordering
    // Each tool_use must have tool_result in the NEXT message (not same message with other content)
    filtered = fixToolUseOrdering(filtered);

    // Before the thinking and cache passes below, so they see the turns that are sent.
    body.messages = filtered;
    dropIncompatibleClaudeThinking(body, provider, model, thinkingReplayOverride);
    filtered = normalizeClaudeFinalAssistantWhitespace(body.messages);
    body.messages = filtered;

    // Check if thinking is enabled AND last message is from user
    const lastMessage = filtered[filtered.length - 1];
    const lastMessageIsUser = lastMessage?.role === "user";
    const thinkingEnabled = body.thinking?.type === "enabled" && lastMessageIsUser;

    // Claude Code-style prompt caching:
    // - cache the second-to-last user turn for conversation reuse
    // - cache the last assistant turn so the next user turn can reuse it
    // Skip in passthrough mode to preserve client's cache_control markers
    const tailCacheTtl = createClaudeTailCacheControl(provider).ttl;
    if (!preserveCacheControl && supportsPromptCaching) {
      const userMessageIndexes = filtered.reduce<number[]>((indexes, msg, index) => {
        if (msg?.role === "user") indexes.push(index);
        return indexes;
      }, []);
      const secondToLastUserIndex =
        userMessageIndexes.length >= 2 ? userMessageIndexes[userMessageIndexes.length - 2] : -1;
      if (secondToLastUserIndex >= 0) {
        markMessageCacheControl(filtered[secondToLastUserIndex], tailCacheTtl);
      }
    }

    // Pass 2 (reverse): add cache_control to last assistant + handle thinking for Anthropic

    // Index of the LAST assistant message in the filtered array. Anthropic
    // enforces the latest assistant message's thinking blocks cannot be
    // modified — preserve them verbatim. Bound store-restored blocks in the
    // trailing tool cycle are protected below too; completed history is unchanged.
    let latestAssistantIndex = -1;
    for (let k = filtered.length - 1; k >= 0; k--) {
      if (filtered[k]?.role === "assistant") {
        latestAssistantIndex = k;
        break;
      }
    }

    // A tool loop remains one active assistant cycle until an ordinary user
    // turn. Signed blocks from every assistant/tool-result pair are immutable.
    const activeAssistantIndexes = new Set<number>();
    let cursor = filtered.length - 1;
    if (filtered[cursor]?.role === "assistant") {
      activeAssistantIndexes.add(cursor--);
    }
    while (cursor >= 0 && filtered[cursor]?.role === "user") {
      const userContent = ensureMessageContentArray(filtered[cursor]);
      if (!userContent.length || userContent.some((block) => block.type !== "tool_result")) break;
      cursor -= 1;
      if (cursor < 0 || filtered[cursor]?.role !== "assistant") break;
      activeAssistantIndexes.add(cursor--);
    }

    let lastAssistantProcessed = false;
    for (let i = filtered.length - 1; i >= 0; i--) {
      const msg = filtered[i];
      const content = ensureMessageContentArray(msg);

      if (msg.role === "assistant" && content.length > 0) {
        // Add cache_control to last block of first (from end) assistant with content
        // Skip in passthrough mode to preserve client's cache_control markers
        if (
          !preserveCacheControl &&
          supportsPromptCaching &&
          !lastAssistantProcessed &&
          markMessageCacheControl(msg, tailCacheTtl)
        ) {
          lastAssistantProcessed = true;
        }

        // Handle thinking blocks for Anthropic-shape endpoints.
        // prepareClaudeRequest is only invoked when targetFormat === claude
        // (translator/index.ts:165-168), so any provider that lands here has
        // a Claude-format upstream: claude native, anthropic-compatible-*,
        // kimi-coding (api.kimi.com/coding/v1/messages), glmt, zai, etc.
        // All of these enforce the same body-shape contract for thinking mode:
        // when body.thinking.type === "enabled" and an assistant turn contains
        // a tool_use, the same content[] must include a thinking (or
        // redacted_thinking) block emitted before the tool_use. Without it,
        // the upstream rejects with errors like:
        //   "thinking is enabled but reasoning_content is missing in
        //    assistant tool call message at index N"  (kimi-coding)
        //   "Invalid signature in thinking block"     (claude native, on
        //                                              cross-provider replay)
        // Guard: never modify EXISTING thinking blocks in the latest assistant
        // message when sending to an Anthropic-native upstream. Anthropic returns
        // 400 "blocks in the latest assistant message cannot be modified" if any
        // field changes. Injecting a NEW thinking block (when none exists) is fine.
        // Older assistant messages can still be rewritten unless their thinking
        // came from the bound store and belongs to the active tool cycle.
        // For non-Anthropic providers: only the text replacement is skipped
        // for the latest assistant (if it already has non-empty thinking text);
        // field cleanup (signature strip, type normalization) still runs.
        const isLatestAssistant = i === latestAssistantIndex;
        const hasRestoredActiveThinking =
          activeAssistantIndexes.has(i) &&
          content
            .filter((block) => block.type === "thinking" || block.type === "redacted_thinking")
            .every(isRestoredClaudeThinkingBlock);
        const latestThinkingBlocks: ClaudeContentBlock[] =
          isLatestAssistant || hasRestoredActiveThinking
            ? content.filter(
                (b: ClaudeContentBlock) => b.type === "thinking" || b.type === "redacted_thinking"
              )
            : [];
        const latestHasExistingThinking = latestThinkingBlocks.length > 0;
        // A synthetic thinking block with an EMPTY signature/data (fabricated by a
        // non-Anthropic provider leg, e.g. codex reasoning_content) is NOT a genuine Claude
        // replay signature. Forwarding it verbatim to a real Anthropic-native upstream always
        // 400s ("Invalid signature in thinking block"), permanently poisoning the combo onto
        // the non-Anthropic leg. Only skip the verbatim-preserve path when every thinking-ish
        // block on the latest assistant message carries a non-empty signature/data.
        const latestHasGenuineThinkingSignature = latestThinkingBlocks.every(
          (b: ClaudeContentBlock) =>
            b.type === "redacted_thinking"
              ? typeof b.data === "string" && (b.data as string).length > 0
              : typeof b.signature === "string" && b.signature.length > 0
        );
        if (
          latestHasExistingThinking &&
          (redactedAllowed || thinkingReplayOverride === "none") &&
          (thinkingReplayOverride === "none" || latestHasGenuineThinkingSignature)
        ) {
          // Anthropic: skip all thinking-block rewrites entirely — the
          // blocks must remain verbatim (type, thinking, signature, data).
          continue;
        }

        let hasToolUse = false;
        let hasThinking = false;

        // Pre-collect tool_use ids in this content[] for reasoningCache
        // lookups when the upstream is a non-Anthropic Claude-shape provider.
        // The cache is keyed by tool_call_id which equals tool_use.id for
        // Anthropic-shape (the same value is reused across formats — see
        // claude-to-openai.ts:63 where openai tool_call.id = claude tool_use.id).
        const toolUseIds: string[] = [];
        if (!redactedAllowed && thinkingReplayOverride !== "none") {
          for (const block of content) {
            if (block.type === "tool_use" && typeof block.id === "string") {
              toolUseIds.push(block.id);
            }
          }
        }

        // Convert thinking blocks for non-Anthropic Claude-shape targets (kimi-coding, glmt,
        // zai, ...): Anthropic targets left this loop above with their blocks untouched.
        // These targets take plain thinking { thinking: <text> } with the real reasoning text
        // from reasoningCache, or NON_ANTHROPIC_THINKING_PLACEHOLDER when the cache misses.
        // Empty text counts as missing for kimi-coding, so never emit an empty field.
        let thinkingBlockIdx = 0;
        for (let b = 0; b < content.length; b++) {
          let block = content[b];
          if (block.type === "thinking" || block.type === "redacted_thinking") {
            // Rewritten below: a copy, as the caller's block can be shared with later targets.
            block = content[b] = { ...block };
            if (isKimiCoding) {
              if (block.type === "redacted_thinking") {
                block.type = "thinking";
                block.thinking = typeof block.thinking === "string" ? block.thinking : "";
              }
              delete block.data;
              delete block.signature;
            } else if (thinkingReplayOverride === "none") {
              // declared no-precursor — leave the replayed block exactly as
              // the client sent it
            } else if (redactedAllowed) {
              // Keep verbatim: genuine signed blocks (e.g. restored by claudeThinkingStore)
              // must reach Anthropic unchanged; unsigned ones are dropped after this pass.
            } else {
              const existing =
                typeof block.thinking === "string" && block.thinking.length > 0
                  ? block.thinking
                  : "";
              let text = existing;
              // For the latest assistant message on non-Anthropic upstreams,
              // preserve the thinking text verbatim when it is already present.
              // Cache lookups and the placeholder fallback only apply to older
              // messages (or to the latest if the client sent empty text).
              if (!text || !latestHasExistingThinking) {
                if (!text) {
                  const pairedToolUseId = toolUseIds[thinkingBlockIdx];
                  if (pairedToolUseId) {
                    const cached = lookupReasoning(
                      buildToolCallCacheKey(opts.reasoningCacheScope, pairedToolUseId)
                    );
                    if (cached) {
                      text = cached;
                      recordReplay();
                    }
                  }
                }
                block.type = "thinking";
                block.thinking = text || NON_ANTHROPIC_THINKING_PLACEHOLDER;
              } else {
                // latestHasExistingThinking + non-empty text: preserve text, still clean up fields
                block.type = "thinking";
              }
              delete block.data;
              delete block.signature;
            }
            hasThinking = true;
            thinkingBlockIdx++;
          }
          if (block.type === "tool_use") hasToolUse = true;
        }

        // Add precursor thinking block if thinking enabled + has tool_use but
        // no existing thinking-ish block. Required for Anthropic-shape
        // thinking-mode upstreams (claude, kimi-coding, glm, …) when the
        // assistant turn's content[] needs a thinking block in front of any
        // tool_use. Use the same provider-aware shape selection as above.
        if (thinkingEnabled && !hasThinking && hasToolUse) {
          if (thinkingReplayOverride === "none") {
            // declared no-precursor — synthesize nothing
          } else if (redactedAllowed) {
            // Inject nothing (see dropUnissuedThinking below).
          } else if (isKimiCoding) {
            content.unshift({
              type: "thinking",
              thinking: "",
            });
          } else {
            let text = "";
            const firstToolUseId = toolUseIds[0];
            if (firstToolUseId) {
              const cached = lookupReasoning(
                buildToolCallCacheKey(opts.reasoningCacheScope, firstToolUseId)
              );
              if (cached) {
                text = cached;
                recordReplay();
              }
            }
            content.unshift({
              type: "thinking",
              thinking: text || NON_ANTHROPIC_THINKING_PLACEHOLDER,
            });
          }
        }
      }
    }
  }

  if (redactedAllowed) {
    dropUnissuedThinking(body);
    // A dropped thinking block can leave a text block with trailing whitespace at the end.
    if (Array.isArray(body.messages)) {
      body.messages = normalizeClaudeFinalAssistantWhitespace(body.messages);
    }
  }

  // 3. Tools: remove all cache_control, add only to the last non-deferred tool
  // Tools with defer_loading=true cannot have cache_control (API rejects it)
  // In passthrough mode, preserve existing cache_control markers
  if (body.tools && Array.isArray(body.tools) && !preserveCacheControl) {
    body.tools = body.tools.map((tool) => {
      const { cache_control, ...rest } = tool;
      return rest;
    });
    if (supportsPromptCaching) {
      for (let i = body.tools.length - 1; i >= 0; i--) {
        if (!body.tools[i].defer_loading) {
          body.tools[i].cache_control = createDefaultClaudeCacheControl(provider);
          break;
        }
      }
    }
  }

  // Anthropic-API hard rules, applied in every mode (including client-marker
  // passthrough): cache_control may never live inside tool_result.content[] and
  // at most 4 blocks may carry cache_control. These are shape requirements of
  // the upstream API, not caching policy, so preserveCacheControl does not
  // exempt them (they were the 400 sources on claude 5.x since 2026-09-29).
  hoistToolResultCacheControl(body);
  if (!preserveCacheControl && supportsPromptCaching) {
    markFinalToolResults(body, createClaudeTailCacheControl(provider).ttl);
  }
  if (supportsPromptCaching) {
    enforceCacheControlBlockLimit(body);
  }

  return body;
}
