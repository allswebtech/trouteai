import { opaqueTokenFingerprint } from "../../utils/opaqueTokenFingerprint.ts";

/**
 * Session ids come from a client header or a content fingerprint, so two API
 * keys can end up with the same one. Rows in context_handoffs and
 * session_model_history are keyed by this scoped id instead, so one key can
 * never read or pre-seed another key's handoff summary or model history.
 * Requests without an API key keep the session id as it is (the rows written before this
 * scope stay readable); one that could pass for a keyed id ("k:" or "anon:") is put under
 * "anon:", so a keyless request never reaches a key's rows.
 */
export function scopeHandoffSessionId(
  sessionId: string | null | undefined,
  apiKeyId: string | null | undefined
): string | null {
  if (!sessionId) return null;
  if (apiKeyId) return `k:${opaqueTokenFingerprint(apiKeyId, { length: 16 })}:${sessionId}`;
  return /^(k|anon):/.test(sessionId) ? `anon:${sessionId}` : sessionId;
}
