/**
 * Requests the gateway makes to itself (the model and combo tests call the chat route in the
 * same process) carry a per-process token in one header. A client cannot know the token, so the
 * headers that only such a call may use (x-internal-test, x-trouteai-connection) are ignored on
 * a client's request. The token lives on globalThis so every bundle of the process shares it.
 */
import { randomUUID } from "node:crypto";

export const INTERNAL_CALL_HEADER = "x-trouteai-internal-call";
const TOKEN_KEY = Symbol.for("trouteai.internalCallToken");

export function internalCallToken(): string {
  const g = globalThis as Record<symbol, unknown>;
  if (typeof g[TOKEN_KEY] !== "string") g[TOKEN_KEY] = randomUUID();
  return g[TOKEN_KEY] as string;
}

type HeaderSource = { headers?: { get?: (name: string) => string | null } } | null | undefined;

/** True for a request this process made to itself. */
export function isInternalCall(request: HeaderSource): boolean {
  const value = request?.headers?.get?.(INTERNAL_CALL_HEADER);
  return typeof value === "string" && value.length > 0 && value === internalCallToken();
}

/**
 * The gateway's own callers: a request this process made, the dashboard's own session, or a
 * management key (the local command token among them). The auth kind is stamped by the
 * middleware after it removed any client-sent value.
 */
export function isGatewayOwnCaller(request: HeaderSource): boolean {
  if (isInternalCall(request)) return true;
  const kind = request?.headers?.get?.("x-trouteai-auth-kind");
  return kind === "dashboard_session" || kind === "management_key";
}
