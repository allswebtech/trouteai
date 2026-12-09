// Tool call helper functions for translator

import { invalidRequestError } from "./claudeRequestParts.ts";

const ALPHANUM9 = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

// Fallback streaming tool_call id when a provider response omits one (index optional).
// `call_<ts>` when no index is given; `call_<index>_<ts>` when an index is supplied.
export function fallbackToolCallId(index?: number): string {
  return index === undefined ? `call_${Date.now()}` : `call_${index}_${Date.now()}`;
}

// Generate unique tool call ID (default long form)
export function generateToolCallId() {
  return `call_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
}

// Generate 9-char [a-zA-Z0-9] id for providers that require it (e.g. Mistral)
function generateToolCallId9(): string {
  let s = "";
  for (let i = 0; i < 9; i++) {
    s += ALPHANUM9[Math.floor(Math.random() * ALPHANUM9.length)];
  }
  return s;
}

type ToolBlock = Record<string, unknown>;
type ToolMessage = { role?: unknown; content?: unknown; tool_call_id?: unknown };

function readToolId(value: unknown): string | undefined {
  if (value == null) return undefined;
  const id = String(value);
  return id.trim() ? id : undefined;
}

/**
 * Give the results that follow one assistant turn the ids of its calls. A result that names a
 * call keeps it (or gets the call's new id when the provider needs generated ids): a result's
 * position says nothing when another one names its call. The other results, in the order they
 * came, then take a call the client sent without an id (`generatedIds`: no result can name it):
 * a result without an id, or one that names no call of this turn. A result without an id that
 * finds no such call takes the next unanswered call. Other results of unknown calls are left
 * alone. Claude-format blocks that change are copies: the caller's content can be shared with
 * later combo targets.
 */
function linkToolResults(
  messages: ToolMessage[],
  start: number,
  pendingIds: Set<string>,
  remappedIds: Map<string, string>,
  generatedIds: Set<string>
): void {
  const loose: Array<{ setId: (id: string) => void; named: boolean }> = [];
  const link = (value: unknown, setId: (id: string) => void) => {
    const originalId = readToolId(value);
    if (originalId === undefined) {
      loose.push({ setId, named: false });
      return;
    }
    const id = remappedIds.get(originalId) ?? originalId;
    if (pendingIds.delete(id)) {
      if (value !== id) setId(id);
    } else if (generatedIds.size > 0) {
      loose.push({ setId, named: true });
    }
  };

  for (let i = start; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === "assistant" || pendingIds.size === 0) break;
    if (msg.role === "tool") {
      link(msg.tool_call_id, (id) => {
        msg.tool_call_id = id;
      });
    } else if (msg.role === "user" && Array.isArray(msg.content)) {
      const content = msg.content as ToolBlock[];
      let ownedContent: ToolBlock[] | undefined;
      content.forEach((block, index) => {
        if (block?.type !== "tool_result") return;
        link(block.tool_use_id, (id) => {
          if (!ownedContent) msg.content = ownedContent = [...content];
          ownedContent[index] = { ...block, tool_use_id: id };
        });
      });
    }
  }

  if (loose.length === 0) return;
  const unnamed: Array<(id: string) => void> = [];
  for (const result of loose) {
    const id = [...pendingIds].find((pending) => generatedIds.has(pending));
    if (id !== undefined) {
      pendingIds.delete(id);
      result.setId(id);
    } else if (!result.named) {
      unnamed.push(result.setId);
    }
  }
  for (const setId of unnamed) {
    const next = pendingIds.values().next();
    if (next.done) break;
    pendingIds.delete(next.value);
    setId(next.value);
  }
}

/**
 * The id given to a Claude tool_use block the client sent without one. It depends only on where
 * the block sits (message and position), so the same history gives the same id on every request:
 * a random id would change the request bytes each turn and miss the provider's prompt cache.
 */
function historyToolCallId(messageIndex: number, callIndex: number): string {
  return `call_noid_${messageIndex}_${callIndex}`;
}

/**
 * Normalise tool calls (type, string arguments, an id on every call) and pair the results of
 * each assistant turn with its calls.
 * @param options.use9CharId - When true, give every call a generated 9-char [a-zA-Z0-9] id (e.g.
 *   Mistral) and move its results to it; when false, keep the client's ids and fill only
 *   missing ones.
 */
export function ensureToolCallIds(body, options?: { use9CharId?: boolean }) {
  if (!body.messages || !Array.isArray(body.messages)) return body;

  const use9CharId = options?.use9CharId === true;

  // This runs first on every path: a null message is refused here in plain words, not as a
  // TypeError of the first helper that reads it.
  if (body.messages.some((msg) => msg == null)) {
    throw invalidRequestError("Invalid request: messages holds a null entry.");
  }

  for (let i = 0; i < body.messages.length; i++) {
    const msg = body.messages[i];
    if (msg.role !== "assistant") continue;
    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    const content = Array.isArray(msg.content) ? msg.content : [];
    if (calls.length === 0 && !content.some((block) => block?.type === "tool_use")) continue;

    const pendingIds = new Set<string>();
    const remappedIds = new Map<string, string>();
    const generatedIds = new Set<string>();

    for (const tc of calls) {
      if (tc == null) throw invalidRequestError("Invalid request: tool_calls holds a null entry.");
      if (!tc.type) {
        tc.type = "function";
      }
      if (tc.function?.arguments && typeof tc.function.arguments !== "string") {
        tc.function.arguments = JSON.stringify(tc.function.arguments);
      }
      const originalId = readToolId(tc.id);
      let id: string;
      if (use9CharId) {
        do {
          id = generateToolCallId9();
        } while (pendingIds.has(id));
        if (originalId !== undefined) remappedIds.set(originalId, id);
      } else {
        id = originalId ?? generateToolCallId();
      }
      if (originalId === undefined) generatedIds.add(id);
      tc.id = id;
      pendingIds.add(id);
    }

    let ownedContent: ToolBlock[] | undefined;
    content.forEach((block, index) => {
      if (block?.type !== "tool_use") return;
      // A non-text id is refused later with a typed 400; it is not made into text here.
      if (block.id != null && typeof block.id !== "string") return;
      const originalId = readToolId(block.id);
      const id = originalId ?? historyToolCallId(i, index);
      if (originalId === undefined) generatedIds.add(id);
      pendingIds.add(id);
      if (block.id !== id) {
        ownedContent ??= [...content];
        ownedContent[index] = { ...block, id };
      }
    });
    if (ownedContent) msg.content = ownedContent;

    linkToolResults(body.messages, i + 1, pendingIds, remappedIds, generatedIds);
  }

  return body;
}

// Get tool_call ids from assistant message (OpenAI format: tool_calls, Claude format: tool_use in content)
export function getToolCallIds(msg) {
  if (msg.role !== "assistant") return [];

  const ids = [];

  // OpenAI format: tool_calls array
  if (msg.tool_calls && Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (tc.id) ids.push(tc.id);
    }
  }

  // Claude format: tool_use blocks in content
  if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (block == null) {
        throw invalidRequestError("Invalid request: a message's content holds a null entry.");
      }
      if (block.type === "tool_use" && block.id) {
        ids.push(block.id);
      }
    }
  }

  return ids;
}

// Check if user message has tool_result for given ids (OpenAI format: role=tool, Claude format: tool_result in content)
export function hasToolResults(msg, toolCallIds) {
  if (!msg || !toolCallIds.length) return false;

  // OpenAI format: role = "tool" with tool_call_id
  if (msg.role === "tool" && msg.tool_call_id) {
    return toolCallIds.includes(msg.tool_call_id);
  }

  // Claude format: tool_result blocks in user message content
  if (msg.role === "user" && Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (block == null) {
        throw invalidRequestError("Invalid request: a message's content holds a null entry.");
      }
      if (block.type === "tool_result" && toolCallIds.includes(block.tool_use_id)) {
        return true;
      }
    }
  }

  return false;
}

// Fix missing tool responses - insert empty tool_result if assistant has tool_use but next message has no tool_result.
// Inserts in the same shape as the opening assistant message: OpenAI tool_calls → role:"tool";
// Claude tool_use blocks → role:"user" with tool_result content blocks.
// With `interrupted` (Kiro), a Claude-format call gets a failed result that says it was
// interrupted (the person pressed Stop) instead of an empty success.
export function fixMissingToolResponses(body, opts: { interrupted?: string } = {}) {
  if (!body.messages || !Array.isArray(body.messages)) return body;

  const newMessages = [];

  for (let i = 0; i < body.messages.length; i++) {
    const msg = body.messages[i];
    const nextMsg = body.messages[i + 1];

    newMessages.push(msg);

    // Check if this is assistant with tool_calls/tool_use
    const toolCallIds = getToolCallIds(msg);
    if (toolCallIds.length === 0) continue;

    // Check if next message has tool_result
    if (nextMsg && !hasToolResults(nextMsg, toolCallIds)) {
      const hasOpenAIToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
      if (hasOpenAIToolCalls) {
        for (const id of toolCallIds) {
          newMessages.push({
            role: "tool",
            tool_call_id: id,
            content: "",
          });
        }
      } else {
        newMessages.push({
          role: "user",
          content: toolCallIds.map((id) =>
            opts.interrupted
              ? { type: "tool_result", tool_use_id: id, content: opts.interrupted, is_error: true }
              : { type: "tool_result", tool_use_id: id, content: "" }
          ),
        });
      }
    }
  }

  body.messages = newMessages;
  return body;
}

/** An orphan Claude tool_result as user content: a line that says what it is, then its content. */
function orphanResultAsText(block) {
  const id = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
  const head =
    `[The result of an earlier tool call${id ? ` (${id})` : ""}` +
    `${block.is_error ? ", which failed" : ""}; the call itself is no longer in this conversation]`;
  const content = block.content;
  if (Array.isArray(content) && content.length > 0) {
    return [{ type: "text", text: head }, ...content.filter((c) => c && typeof c === "object")];
  }
  const text = typeof content === "string" ? content : "";
  return [{ type: "text", text: text ? `${head}\n${text}` : head }];
}

// Strip tool-result carriers whose id has no matching tool call anywhere in the
// conversation. Mirrors fixMissingToolResponses on the result side: that helper
// ensures every call has a result; this one ensures every result has a call.
// Client-side history truncation/compaction can drop the assistant turn that
// issued a tool call while leaving its stale tool result behind, which strict
// upstream APIs reject before model execution. Handles both OpenAI-format
// role:"tool" messages and Claude-format tool_result content blocks. Drops a
// user message entirely if stripping empties its content array. Returns the
// same body reference when nothing needs to change (no-op fast path).
// With `keepText` (an upstream that can take the result as text, Kiro), a Claude-format orphan
// tool_result is not dropped but replaced by a text block that says it is the result of an
// earlier tool call, followed by its own content (text, images, documents): after a compaction
// the call is gone, but what the tool returned is still what the conversation was built on.
export function stripOrphanedToolResults(body, opts: { keepText?: boolean } = {}) {
  if (!body.messages || !Array.isArray(body.messages)) return body;

  const knownCallIds = new Set<string>();
  for (const msg of body.messages) {
    for (const id of getToolCallIds(msg)) {
      knownCallIds.add(id);
    }
  }

  let changed = false;
  const filteredMessages = [];

  for (const msg of body.messages) {
    if (msg.role === "tool" && msg.tool_call_id) {
      if (knownCallIds.has(msg.tool_call_id)) {
        filteredMessages.push(msg);
      } else {
        changed = true;
      }
      continue;
    }

    if (Array.isArray(msg.content)) {
      const isOrphan = (block) =>
        block?.type === "tool_result" &&
        !(typeof block.tool_use_id === "string" && knownCallIds.has(block.tool_use_id));
      const cleanedContent = opts.keepText
        ? msg.content.flatMap((block) => (isOrphan(block) ? orphanResultAsText(block) : [block]))
        : msg.content.filter((block) => !isOrphan(block));
      if (opts.keepText && msg.content.some(isOrphan)) {
        changed = true;
        msg.content = cleanedContent;
        filteredMessages.push(msg);
        continue;
      }

      if (cleanedContent.length !== msg.content.length) {
        changed = true;
        if (cleanedContent.length === 0) continue;
        msg.content = cleanedContent;
      }
    }

    filteredMessages.push(msg);
  }

  if (!changed) return body;
  body.messages = filteredMessages;
  return body;
}
