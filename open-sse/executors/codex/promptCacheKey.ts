/**
 * The prompt-cache key (and session id) of a Codex request: one per conversation.
 *
 * The Codex backend keeps a prompt cache per `prompt_cache_key`. The official client sends its
 * conversation id there. A client that names no session used to fall back to the account's
 * workspace id, so every conversation of a workspace shared one cache partition and pushed the
 * others out. Order:
 *
 *   1. `prompt_cache_key`, then `session_id` / `conversation_id` from the body;
 *   2. a session in Anthropic-style `metadata` (`session_id`, or the JSON `user_id`);
 *   2b. Claude Code's own session header (`x-claude-code-session-id`), so two Claude Code
 *      sessions routed to Codex get two cache partitions;
 *   3. a UUID derived from what a conversation starts with and never changes (instructions, the
 *      leading system/developer message, the first user message) plus the account and model;
 *   4. the workspace id, only for a request with nothing to key on.
 */

import { createHash } from "node:crypto";
import { normalizeCodexSessionId } from "../../config/codexClient.ts";
import { CODEX_CHAT_DEFAULT_INSTRUCTIONS } from "../../config/codexInstructions.ts";

const SEED_PREFIX = "trouteai:codex-prompt-cache-key:v1:";
const MAX_USER_ID_CHARS = 4096;

type JsonRecord = Record<string, unknown>;

export interface CodexCacheKeyCredentials {
  connectionId?: string | null;
  providerSpecificData?: Record<string, unknown> | null;
}

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** A sha256 digest shaped as an RFC 4122 v4 UUID (version and variant bits set). */
function stableUuidV4(seed: string): string {
  const bytes = Buffer.from(createHash("sha256").update(seed).digest().subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * A session named in Anthropic-style `metadata`: `session_id` / `sessionId`, or the same field in
 * a JSON `user_id`. An account or user string alone is never a conversation.
 */
export function codexMetadataSessionId(body: unknown): string | null {
  const metadata = asRecord(asRecord(body)?.metadata);
  if (!metadata) return null;
  const direct =
    normalizeCodexSessionId(metadata.session_id) || normalizeCodexSessionId(metadata.sessionId);
  if (direct) return direct;
  const userId = metadata.user_id;
  if (typeof userId !== "string" || userId.length > MAX_USER_ID_CHARS) return null;
  const trimmed = userId.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = asRecord(JSON.parse(trimmed));
    return (
      normalizeCodexSessionId(parsed?.session_id) || normalizeCodexSessionId(parsed?.sessionId)
    );
  } catch {
    return null;
  }
}

/**
 * One message's content as a digest of all of it (text parts in order, then image or file
 * references in order), so two openings that share a long prefix, or differ only in an image,
 * never share a key. Empty content gives "".
 */
function contentDigest(content: unknown): string {
  if (typeof content === "string") {
    const text = content.trim();
    return text ? sha256Hex(`t:${text}`) : "";
  }
  if (!Array.isArray(content) || content.length === 0) return "";
  const texts: string[] = [];
  const refs: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      if (part.trim()) texts.push(part.trim());
      continue;
    }
    const rec = asRecord(part);
    if (!rec) continue;
    const text = nonEmptyString(rec.text) || nonEmptyString(rec.input_text);
    if (text) texts.push(text);
    const ref = rec.image_url ?? rec.source ?? rec.file_id ?? rec.input_file;
    const refText =
      nonEmptyString(ref) ||
      nonEmptyString(asRecord(ref)?.url) ||
      nonEmptyString(asRecord(ref)?.file_id) ||
      nonEmptyString(asRecord(ref)?.data);
    if (refText) refs.push(sha256Hex(refText));
  }
  if (texts.length === 0 && refs.length === 0) {
    try {
      return sha256Hex(`j:${JSON.stringify(content)}`);
    } catch {
      return "";
    }
  }
  return sha256Hex(JSON.stringify([texts, refs]));
}

/** The leading system/developer message and the first user message of the conversation. */
function conversationOpening(body: JsonRecord): { leading: string; firstUser: string } {
  if (typeof body.input === "string") return { leading: "", firstUser: contentDigest(body.input) };
  const items = Array.isArray(body.input)
    ? body.input
    : Array.isArray(body.messages)
      ? body.messages
      : [];
  let leading = "";
  for (const item of items) {
    const rec = asRecord(item);
    if (!rec) continue;
    const role = typeof rec.role === "string" ? rec.role.toLowerCase() : "";
    if (role === "user") return { leading, firstUser: contentDigest(rec.content) };
    if (!leading && (role === "system" || role === "developer")) {
      leading = contentDigest(rec.content);
    }
  }
  return { leading, firstUser: "" };
}

function accountScope(credentials: CodexCacheKeyCredentials | null | undefined): string {
  const psd = credentials?.providerSpecificData ?? null;
  return (
    nonEmptyString(credentials?.connectionId) ||
    nonEmptyString(psd?.workspaceId) ||
    nonEmptyString(psd?.accountId) ||
    "default"
  );
}

/**
 * A stable UUID for a conversation that names no session: turns 1..N share it, conversations
 * with the same system prompt but another first question get another one, and another account or
 * model gets another one. Null when the body has nothing to key on.
 */
export function deriveCodexConversationCacheKey(
  body: JsonRecord | null,
  credentials: CodexCacheKeyCredentials | null | undefined
): string | null {
  if (!body) return null;
  const rawInstructions = nonEmptyString(body.instructions);
  const instructions =
    rawInstructions && rawInstructions !== CODEX_CHAT_DEFAULT_INSTRUCTIONS
      ? sha256Hex(`t:${rawInstructions}`)
      : "";
  const { leading, firstUser } = conversationOpening(body);
  if (!instructions && !leading && !firstUser) return null;
  const model = nonEmptyString(body.model) || "";
  return stableUuidV4(
    `${SEED_PREFIX}${JSON.stringify([accountScope(credentials), model, instructions, leading, firstUser])}`
  );
}

/** Claude Code's session header among the client's headers (any letter case), or null. */
export function claudeCodeSessionHeader(
  clientHeaders: Record<string, string> | null | undefined
): string | null {
  if (!clientHeaders || typeof clientHeaders !== "object") return null;
  for (const [name, value] of Object.entries(clientHeaders)) {
    if (name.toLowerCase() === "x-claude-code-session-id") return normalizeCodexSessionId(value);
  }
  return null;
}

/** The prompt-cache key / session id for this request (see the order at the top). */
export function resolveCodexPromptCacheKey(
  credentials: CodexCacheKeyCredentials | null | undefined,
  body: JsonRecord | null,
  clientHeaders?: Record<string, string> | null
): string | null {
  return (
    normalizeCodexSessionId(body?.prompt_cache_key) ||
    normalizeCodexSessionId(body?.session_id) ||
    normalizeCodexSessionId(body?.conversation_id) ||
    codexMetadataSessionId(body) ||
    claudeCodeSessionHeader(clientHeaders) ||
    deriveCodexConversationCacheKey(body, credentials) ||
    normalizeCodexSessionId(credentials?.providerSpecificData?.workspaceId) ||
    null
  );
}
