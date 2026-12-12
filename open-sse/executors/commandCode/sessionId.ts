/**
 * One session id per conversation for Command Code's `/alpha/generate` endpoint.
 *
 * Command Code keys its prompt cache on the session the client sends (the `x-session-id` header
 * and the envelope `threadId`). Its own CLI makes one UUID per conversation and keeps it for every
 * turn; a new id per request makes each turn look like a new conversation, so the whole prefix is
 * cached again. The id is therefore derived, not random:
 *
 *   1. a session the client names (`prompt_cache_key`, a session/thread header, a session field in
 *      the body or its metadata): used as is when it already is a UUID, hashed into one otherwise;
 *   2. else the start of the conversation (system text + first user turn), which stays the same
 *      while later turns are added;
 *   3. a random UUID only when there is nothing to key on.
 *
 * Every hashed id is salted with the tenant key (the connection id, else the API key), so two
 * connections that open with the same words never share an upstream session. The client session
 * and the tenant key only feed the hash; neither is logged or sent upstream as it is.
 */

import { createHash, randomUUID } from "node:crypto";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH_NAMESPACE = "trouteai:commandcode:";
const MAX_CLIENT_SESSION_LENGTH = 256;
const MAX_METADATA_USER_ID_LENGTH = 4096;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
/** A Claude Code `metadata.user_id` of the form `user_<..>_account_<..>_session_<uuid>`. */
const USER_ID_SESSION_RE =
  /_session_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

const SESSION_HEADER_NAMES = [
  "x-opencode-session",
  "x-session-id",
  "x-claude-code-session-id",
  "x-session-affinity",
  "session_id",
  "session-id",
  "x-session_id",
  "x-thread-id",
  "thread_id",
  "thread-id",
] as const;
const SESSION_BODY_NAMES = [
  "session_id",
  "sessionId",
  "thread_id",
  "threadId",
  "conversation_id",
  "conversationId",
] as const;

type JsonRecord = Record<string, unknown>;

export interface CommandCodeSessionInput {
  /** The request body before the envelope is built; it may name the client's session. */
  body: unknown;
  /** The envelope `params`: the normalised `system` text and `messages`. */
  params: { system?: unknown; messages?: unknown };
  /** The client's request headers; a session header wins over body fields. */
  clientHeaders?: Record<string, string> | null;
  /** Per-tenant salt: the connection id, else the API key. Only ever hashed. */
  tenantKey: string;
}

function asRecord(value: unknown): JsonRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

/** True when the value is a UUID, the shape Command Code takes as `threadId`. */
export function isCommandCodeThreadId(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value.trim());
}

/** A sha256 digest shaped as an RFC 4122 v4 UUID (version and variant bits set). */
function toV4Uuid(digest: Buffer): string {
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function hashedId(kind: string, tenantKey: string, value: string): string {
  return toV4Uuid(
    createHash("sha256")
      .update(`${HASH_NAMESPACE}${kind}\0`)
      .update(tenantKey)
      .update("\0")
      .update(value)
      .digest()
  );
}

function sessionValue(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MAX_CLIENT_SESSION_LENGTH) return undefined;
  if (CONTROL_CHARS_RE.test(value)) return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function bodySession(value: unknown): string | undefined {
  const input = asRecord(value);
  if (!input) return undefined;
  for (const key of SESSION_BODY_NAMES) {
    const found = sessionValue(input[key]);
    if (found) return found;
  }
  return undefined;
}

/** The session inside Claude Code's `metadata.user_id` (a JSON object or the `_session_` form). */
function userIdSession(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MAX_METADATA_USER_ID_LENGTH) return undefined;
  const suffix = USER_ID_SESSION_RE.exec(value);
  if (suffix) return suffix[1];
  if (!value.startsWith("{")) return undefined;
  try {
    return bodySession(JSON.parse(value));
  } catch {
    return undefined;
  }
}

/**
 * The session the client names, or undefined. An account or user id alone is never one. Also
 * used by the Cursor executor, which keys its upstream conversation the same way.
 */
export function clientSession(
  body: unknown,
  clientHeaders: Record<string, string> | null | undefined
): string | undefined {
  const input = asRecord(body);
  const cacheKey = sessionValue(input?.prompt_cache_key);
  if (cacheKey) return cacheKey;
  if (clientHeaders && typeof clientHeaders === "object") {
    const lowered = new Map<string, unknown>();
    for (const [key, value] of Object.entries(clientHeaders)) lowered.set(key.toLowerCase(), value);
    for (const name of SESSION_HEADER_NAMES) {
      const found = sessionValue(lowered.get(name));
      if (found) return found;
    }
  }
  const metadata = asRecord(input?.metadata);
  return bodySession(metadata) || userIdSession(metadata?.user_id) || bodySession(input);
}

/** System text + first user turn of the envelope params; null when both are empty. */
function conversationStart(params: CommandCodeSessionInput["params"]): string | null {
  const system = typeof params.system === "string" ? params.system : "";
  const messages = Array.isArray(params.messages) ? params.messages : [];
  const firstUser = messages.find((message) => asRecord(message)?.role === "user") as
    JsonRecord | undefined;
  const firstUserContent = firstUser ? JSON.stringify(firstUser.content ?? "") : "";
  if (!system && !firstUserContent) return null;
  return `${system}\0${firstUserContent}`;
}

/**
 * The id sent as both `x-session-id` and the envelope `threadId`. The same conversation and
 * tenant give the same id; anything else gives another one.
 */
export function commandCodeSessionId(input: CommandCodeSessionInput): string {
  const client = clientSession(input.body, input.clientHeaders);
  if (client) {
    if (isCommandCodeThreadId(client)) return client.trim().toLowerCase();
    return hashedId("client", input.tenantKey, client);
  }
  const start = conversationStart(input.params);
  if (start === null) return randomUUID();
  return hashedId("prefix", input.tenantKey, start);
}
