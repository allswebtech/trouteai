import type { AuthSubject } from "./types";

/**
 * A client's real work, for an updater's quiet moment. The HTTP server (scripts/dev/client-work.mjs)
 * gives every request a ticket in this header and keeps the count on
 * globalThis.__trouteaiClientWork; GET /api/health/ready reports it. The pipeline begins the count
 * of a client API request once it passed the sign-in.
 *
 * Keep in sync with WORK_TICKET_HEADER in scripts/dev/client-work.mjs.
 */
export const WORK_TICKET_HEADER = "x-trouteai-work-ticket";

declare global {
  var __trouteaiClientWork:
    { inFlight: number; lastRequestAt: number; begin?: (ticket: string) => boolean } | undefined;
}

/**
 * Who is a client at work: an API key, a relay token, an SSO user, or anyone on a keyless install
 * (REQUIRE_API_KEY=false, where every client is anonymous). Not the dashboard session (its pages
 * call the client API for lists and settings) and not the WebSocket handshake (a metadata read).
 */
export function isClientWork(subject: AuthSubject): boolean {
  switch (subject.kind) {
    case "client_api_key":
    case "relay_token":
    case "sso_user":
      return true;
    case "anonymous":
      return subject.id === "local";
    default:
      return false;
  }
}

/** Counts the request with `ticket` as a client's work when `subject` is a client at work. */
export function beginClientWork(ticket: string | null, subject: AuthSubject): boolean {
  if (!ticket || !isClientWork(subject)) return false;
  try {
    return globalThis.__trouteaiClientWork?.begin?.(ticket) === true;
  } catch {
    // A count is never a reason to fail the request.
    return false;
  }
}
