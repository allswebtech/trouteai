/**
 * The conversation id sent to Cursor in AgentRunRequest.conversation_id.
 *
 * Cursor sends a run to the backend that holds that conversation's prompt cache. A new random id
 * per request lands each agentic turn on some backend, so the cache hits only by luck. Every turn
 * of one client conversation therefore carries the same id:
 *
 *   1. `conversation_id` in the body, unchanged (as before);
 *   2. else the session the client names (header, body or metadata field, `prompt_cache_key`);
 *   3. else a fingerprint of the conversation start (model, system prompt, first user turn, tool
 *      names), which stays the same while later turns are added;
 *   4. a random UUID only when there is nothing to key on.
 *
 * Derived ids are hashed with the connection id, so two connections never share an upstream
 * conversation and the client's own identifier never reaches Cursor. Only the wire id changes:
 * the executor's session manager keeps its own per-request key, so parallel requests of one
 * client session (subagents) never share an h2 tool-resume stream.
 */
import { createHash, randomUUID } from "node:crypto";
import { generateSessionId } from "../../services/sessionManager.ts";
import { clientSession } from "../commandCode/sessionId.ts";

const HASH_NAMESPACE = "trouteai:cursor-conversation:";

/** A sha256 digest shaped as an RFC 4122 v4 UUID, so Cursor sees a normal id. */
function uuidFromHash(kind: string, connectionId: string, value: string): string {
  const bytes = createHash("sha256")
    .update(`${HASH_NAMESPACE}${kind}\0`)
    .update(connectionId)
    .update("\0")
    .update(value)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function resolveCursorWireConversationId(
  body: Record<string, unknown> | null | undefined,
  clientHeaders: Record<string, string> | null | undefined,
  connectionId: string | null | undefined
): string {
  const input = body && typeof body === "object" ? body : {};
  if (typeof input.conversation_id === "string" && input.conversation_id) {
    return input.conversation_id;
  }
  const scope = connectionId || "";
  const session = clientSession(input, clientHeaders);
  if (session) return uuidFromHash("session", scope, session);
  const fingerprint = generateSessionId(input as Parameters<typeof generateSessionId>[0]);
  if (fingerprint) return uuidFromHash("fingerprint", scope, fingerprint);
  return randomUUID();
}
