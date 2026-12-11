import { createHash } from "node:crypto";
import { invalidRequestError } from "./claudeRequestParts.ts";
import { coerceToolCallArguments } from "./toolArguments.ts";

// Tool call helper functions for translator

const ALPHANUM9 = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

type JsonRecord = Record<string, unknown>;
type ToolNameAliases = Map<string, string>;

interface ToolFunction extends JsonRecord {
  name?: unknown;
  arguments?: unknown;
}

interface ToolCallRecord extends JsonRecord {
  id?: unknown;
  type?: unknown;
  function?: ToolFunction;
}

interface ToolContentBlock extends JsonRecord {
  type?: unknown;
  id?: unknown;
  tool_use_id?: unknown;
}

interface ToolMessage extends JsonRecord {
  role?: unknown;
  tool_calls?: ToolCallRecord[];
  tool_call_id?: unknown;
  content?: unknown;
}

interface ToolCallBody extends JsonRecord {
  messages?: ToolMessage[];
}

function toRecord(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}

function aliasOpenAIToolName(name: unknown, maxLength: number, aliases: ToolNameAliases): unknown {
  if (typeof name !== "string" || name.length === 0) return name;

  const safe = name.replace(/[^A-Za-z0-9_-]/g, "_");
  if (safe === name && safe.length <= maxLength) return safe;

  const hash = createHash("sha256").update(name).digest("hex").slice(0, 12);
  const prefixLength = Math.max(0, maxLength - hash.length - 1);
  const shortened =
    prefixLength > 0 ? `${safe.slice(0, prefixLength)}_${hash}` : hash.slice(0, maxLength);
  aliases.set(shortened, name);
  return shortened;
}

/**
 * Mutates an OpenAI-compatible request so every function name satisfies a
 * provider's maximum length and `[A-Za-z0-9_-]` character constraints.
 * Returns alias → original entries for response restoration.
 * Rejects ambiguous aliases before changing any name in the request.
 */
export function normalizeOpenAIToolNames(body: unknown, maxLength: number): ToolNameAliases {
  const aliases: ToolNameAliases = new Map();
  const root = toRecord(body);
  if (!root || !Number.isInteger(maxLength) || maxLength < 1) return aliases;

  const updates: Array<{ target: JsonRecord; name: string }> = [];
  const claimedNames = new Map<string, { original: string; aliased: boolean }>();
  const planAlias = (target: JsonRecord): void => {
    const original = target.name;
    if (typeof original !== "string") return;
    const name = aliasOpenAIToolName(original, maxLength, aliases);
    if (typeof name !== "string") return;

    // Response restoration also falls back to case-insensitive matching. A generated
    // alias must not shadow another original, including an already valid short name.
    const key = name.toLowerCase();
    const aliased = name !== original;
    const claimed = claimedNames.get(key);
    if (claimed && claimed.original !== original && (claimed.aliased || aliased)) {
      throw new Error("Tool names become ambiguous after length normalization.");
    }
    if (!claimed || aliased) claimedNames.set(key, { original, aliased });
    updates.push({ target, name });
  };

  if (Array.isArray(root.tools)) {
    for (const tool of root.tools) {
      const fn = toRecord(toRecord(tool)?.function);
      if (fn) planAlias(fn);
    }
  }

  const toolChoiceFunction = toRecord(toRecord(root.tool_choice)?.function);
  if (toolChoiceFunction) planAlias(toolChoiceFunction);

  if (Array.isArray(root.messages)) {
    for (const message of root.messages) {
      const msg = toRecord(message);
      if (!msg) continue;
      if (Array.isArray(msg.tool_calls)) {
        for (const toolCall of msg.tool_calls) {
          const fn = toRecord(toRecord(toolCall)?.function);
          if (fn) planAlias(fn);
        }
      }
      if (msg.role === "tool") planAlias(msg);
    }
  }

  for (const { target, name } of updates) target.name = name;
  return aliases;
}

/**
 * A tool-name lookup for names that come back from an upstream. Some providers and models return
 * a tool call's name in another case ("bash" for the declared "Bash"): an exact match is tried
 * first, then a case-insensitive one. Returns undefined when nothing matches.
 */
export function caseInsensitiveToolNameLookup(
  name: unknown,
  map: Map<string, string> | null | undefined
): string | undefined {
  if (!(map instanceof Map) || map.size === 0 || typeof name !== "string" || !name) {
    return undefined;
  }
  const exact = map.get(name);
  if (exact !== undefined) return exact;
  const lowerName = name.toLowerCase();
  for (const [key, value] of map) {
    if (key.toLowerCase() === lowerName) return value;
  }
  return undefined;
}

/** Restore normalized function names in OpenAI Chat Completions responses. */
export function restoreOpenAIToolNames(body: unknown, aliases: unknown): boolean {
  if (!(aliases instanceof Map) || aliases.size === 0) return false;
  const root = toRecord(body);
  if (!root || !Array.isArray(root.choices)) return false;

  let changed = false;
  const restoreCalls = (calls: unknown): void => {
    if (!Array.isArray(calls)) return;
    for (const toolCall of calls) {
      const fn = toRecord(toRecord(toolCall)?.function);
      if (!fn || typeof fn.name !== "string") continue;
      const original = caseInsensitiveToolNameLookup(fn.name, aliases);
      if (typeof original !== "string" || original === fn.name) continue;
      fn.name = original;
      changed = true;
    }
  };

  for (const choice of root.choices) {
    const record = toRecord(choice);
    if (!record) continue;
    restoreCalls(toRecord(record.delta)?.tool_calls);
    restoreCalls(toRecord(record.message)?.tool_calls);
  }

  return changed;
}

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
      const content = msg.content as ToolContentBlock[];
      let ownedContent: ToolContentBlock[] | undefined;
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
      // Normalize the arguments to a valid JSON string so strict upstreams never 400 on a
      // missing/null/empty field or a replayed unparseable fragment. A valid JSON object string
      // is kept byte-for-byte; a plain object is serialized once; anything else becomes "{}".
      // A missing `function` object is never made up.
      if (tc.function && typeof tc.function === "object") {
        tc.function.arguments = coerceToolCallArguments(tc.function.arguments);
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

    let ownedContent: ToolContentBlock[] | undefined;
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
export function getToolCallIds(msg: ToolMessage): string[] {
  if (msg.role !== "assistant") return [];

  const ids: string[] = [];

  // OpenAI format: tool_calls array
  if (msg.tool_calls && Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (tc.id) ids.push(String(tc.id));
    }
  }

  // Claude format: tool_use blocks in content
  if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (block == null) {
        throw invalidRequestError("Invalid request: a message's content holds a null entry.");
      }
      if (block.type === "tool_use" && block.id) {
        ids.push(String(block.id));
      }
    }
  }

  return ids;
}

// Check if user message has tool_result for given ids (OpenAI format: role=tool, Claude format: tool_result in content)
export function hasToolResults(
  msg: ToolMessage | null | undefined,
  toolCallIds: string[]
): boolean {
  if (!msg || !toolCallIds.length) return false;

  // OpenAI format: role = "tool" with tool_call_id
  if (msg.role === "tool" && msg.tool_call_id) {
    return toolCallIds.includes(String(msg.tool_call_id));
  }

  // Claude format: tool_result blocks in user message content
  if (msg.role === "user" && Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (block == null) {
        throw invalidRequestError("Invalid request: a message's content holds a null entry.");
      }
      if (
        block.type === "tool_result" &&
        block.tool_use_id &&
        toolCallIds.includes(String(block.tool_use_id))
      ) {
        return true;
      }
    }
  }

  return false;
}

// The ids a single message answers: an OpenAI-format role:"tool" message answers one id, a
// Claude-format user message answers one per tool_result block. Returns [] for anything else,
// which the scan below treats as the end of the run of tool responses.
function toolResultIdsOf(msg): string[] {
  if (!msg) return [];
  if (msg.role === "tool" && msg.tool_call_id != null) {
    return [String(msg.tool_call_id)];
  }
  if (msg.role === "user" && Array.isArray(msg.content)) {
    const ids: string[] = [];
    for (const block of msg.content) {
      if (block == null) {
        throw invalidRequestError("Invalid request: a message's content holds a null entry.");
      }
      if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
        ids.push(block.tool_use_id);
      }
    }
    return ids;
  }
  return [];
}

// Fix missing tool responses - insert empty tool_result if assistant has tool_use but next message has no tool_result.
// Inserts in the same shape as the opening assistant message: OpenAI tool_calls → role:"tool";
// Claude tool_use blocks → role:"user" with tool_result content blocks.
// With `interrupted` (Kiro), a Claude-format call gets a failed result that says it was
// interrupted (the person pressed Stop) instead of an empty success.
// With `nextTurnOnly` (Kiro) only the old rule applies: fill every call when the next message
// answers none of them. Kiro's own turn builder handles partly answered and trailing tool turns
// (it drops or demotes the unpaired calls), and an invented empty result would replace that.
export function fixMissingToolResponses(
  body,
  opts: { interrupted?: string; nextTurnOnly?: boolean } = {}
) {
  if (!body.messages || !Array.isArray(body.messages)) return body;

  const newMessages = [];
  // A client's user turn that gets missing tool_result blocks is replaced by a copy (by its
  // index), never changed: the body is a shallow copy, its messages belong to the client, and a
  // combo's later step (Kiro, with its own rule for unpaired calls) must not see invented results.
  let replaced: Map<number, unknown> | null = null;

  // Empty OpenAI-shape results wait for the end of their turn's run of real results.
  let runEnd = -1;
  let runMissing: string[] = [];

  for (let i = 0; i < body.messages.length; i++) {
    const msg = replaced?.get(i) ?? body.messages[i];

    newMessages.push(msg);
    if (i === runEnd) {
      for (const id of runMissing)
        newMessages.push({ role: "tool", tool_call_id: id, content: "" });
      runEnd = -1;
    }

    // Check if this is assistant with tool_calls/tool_use
    const toolCallIds = getToolCallIds(msg);
    if (toolCallIds.length === 0) continue;

    // Collect every id already answered by the whole run of tool responses that follows this
    // assistant turn, not just the first message. OpenAI format puts each result in its own
    // role:"tool" message, so a multi-call turn is answered across several consecutive
    // messages; a Claude-format user message may answer several at once. Scanning only the
    // first message let a partially answered multi-call turn (one id answered, the rest
    // missing) reach a strict upstream and 400. A trailing assistant turn with no results at
    // all answers nothing, so every id is filled.
    const answered = new Set<string>();
    let claudeResultMsg = null;
    let claudeResultIndex = -1;
    if (opts.nextTurnOnly) {
      const nextMsg = body.messages[i + 1];
      if (!nextMsg || hasToolResults(nextMsg, toolCallIds)) continue;
    }
    let runEndIndex = i;
    for (let j = i + 1; !opts.nextTurnOnly && j < body.messages.length; j++) {
      const ids = toolResultIdsOf(body.messages[j]);
      if (ids.length === 0) break;
      runEndIndex = j;
      if (!claudeResultMsg && body.messages[j].role === "user") {
        claudeResultMsg = body.messages[j];
        claudeResultIndex = j;
      }
      for (const id of ids) answered.add(id);
    }

    const missing = toolCallIds.filter((id) => !answered.has(id));
    if (missing.length === 0) continue;

    const hasOpenAIToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
    if (hasOpenAIToolCalls) {
      // Each empty result is its own role:"tool" message, after the real ones: a later pass
      // that links results to calls by position must not hand a real result to another call.
      if (runEndIndex === i) {
        for (const id of missing) newMessages.push({ role: "tool", tool_call_id: id, content: "" });
      } else {
        runEnd = runEndIndex;
        runMissing = missing;
      }
    } else {
      const makeBlock = (id: string) =>
        opts.interrupted
          ? { type: "tool_result", tool_use_id: id, content: opts.interrupted, is_error: true }
          : { type: "tool_result", tool_use_id: id, content: "" };
      if (claudeResultMsg && Array.isArray(claudeResultMsg.content)) {
        // Add the missing blocks to the user turn that already carries the real results, so the
        // conversation keeps one user turn after the assistant instead of two in a row. Claude
        // wants every tool_result before other content in that turn, so they go first.
        const results = [];
        const rest = [];
        for (const block of claudeResultMsg.content) {
          (block?.type === "tool_result" ? results : rest).push(block);
        }
        if (replaced === null) replaced = new Map();
        replaced.set(claudeResultIndex, {
          ...claudeResultMsg,
          content: [...results, ...missing.map(makeBlock), ...rest],
        });
      } else {
        newMessages.push({ role: "user", content: missing.map(makeBlock) });
      }
    }
  }

  body.messages = newMessages;
  return body;
}

/**
 * Move tool results that a client placed after a later message back into their assistant
 * turn's run of results. A client that steers mid-turn (a queued user message, a task
 * notification) can send [assistant(calls c1, c2), tool(c1), user, tool(c2)], and strict
 * upstreams reject that ("insufficient tool messages following tool_calls message"). The result
 * belongs to the turn, so it moves up to the end of the run, above the interrupting message.
 * The window ends at the next assistant message, so a later turn's pairing is never touched;
 * results that answer no open call stay where they are.
 *
 * One forward pass: each turn's window is scanned ahead at most once (at its first interrupting
 * message, after which the window is closed), so the cost stays linear in the number of
 * messages. The client's array is never written to: when something moves, `body.messages` is
 * replaced by a new array (a combo's next step still sees the client's own order).
 */
export function repairDisplacedToolResults(body) {
  if (!body?.messages || !Array.isArray(body.messages)) return body;
  const messages = body.messages;
  // Built only once a result has to move; until then nothing is copied.
  let out: unknown[] | null = null;
  // Indexes of results already placed earlier, at the end of their turn's run.
  let moved: Set<number> | null = null;
  let openIds: Set<string> | null = null;

  for (let i = 0; i < messages.length; i++) {
    if (moved !== null && moved.has(i)) continue;
    const msg = messages[i];
    // A null or non-object entry is refused with a 400 further on; leave it where it is.
    if (msg && typeof msg === "object") {
      const ids = getToolCallIds(msg);
      if (ids.length > 0) {
        openIds = new Set(ids.map(String));
      } else if (openIds !== null && openIds.size > 0) {
        const open = openIds;
        if (msg.role === "assistant") {
          openIds = null;
        } else {
          const answered = toolResultIdsOf(msg).filter((id) => open.has(id));
          if (answered.length > 0) {
            // A member of the run, where it belongs.
            for (const id of answered) open.delete(id);
          } else {
            // A non-result message inside the turn's window: the turn's later results go here,
            // above it, and the window closes (nothing after it can still join the run).
            const ahead = laterResultsOfTurn(messages, i + 1, open);
            openIds = null;
            if (ahead.length > 0) {
              if (out === null) out = messages.slice(0, i);
              if (moved === null) moved = new Set();
              for (const idx of ahead) {
                out.push(messages[idx]);
                moved.add(idx);
              }
            }
          }
        }
      }
    }
    if (out !== null) out.push(msg);
  }
  if (out !== null) body.messages = out;
  return body;
}

// The indexes, in order, of the messages from `start` up to the next assistant turn that answer
// one of the still-open ids (each one at least one id no earlier one answered).
function laterResultsOfTurn(messages, start: number, open: Set<string>): number[] {
  const ahead: number[] = [];
  const stillOpen = new Set(open);
  for (let j = start; j < messages.length && stillOpen.size > 0; j++) {
    const later = messages[j];
    if (!later || typeof later !== "object") continue;
    if (later.role === "assistant") break;
    const resolved = toolResultIdsOf(later).filter((id) => stillOpen.has(id));
    if (resolved.length === 0) continue;
    ahead.push(j);
    for (const id of resolved) stillOpen.delete(id);
  }
  return ahead;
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
  const filteredMessages: ToolMessage[] = [];

  for (const msg of body.messages) {
    if (msg.role === "tool" && msg.tool_call_id) {
      if (knownCallIds.has(String(msg.tool_call_id))) {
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
      // A changed message is a copy: the client's message objects are shared by every combo
      // step, and a Kiro step keeps orphans as text that an earlier step would have removed.
      if (opts.keepText && msg.content.some(isOrphan)) {
        changed = true;
        filteredMessages.push({ ...msg, content: cleanedContent });
        continue;
      }

      if (cleanedContent.length !== msg.content.length) {
        changed = true;
        if (cleanedContent.length === 0) continue;
        filteredMessages.push({ ...msg, content: cleanedContent });
        continue;
      }
    }

    filteredMessages.push(msg);
  }

  if (!changed) return body;
  body.messages = filteredMessages;
  return body;
}
