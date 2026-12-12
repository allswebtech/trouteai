/**
 * The work this server does for its clients, for an updater that waits for a quiet moment:
 * GET /api/health/ready reports it as `inFlight` and `idleMs` (src/lib/health/readiness.ts).
 *
 * Only a client's real work counts: a request on a client API path that passed the API sign-in
 * (the authz pipeline says so, src/server/authz/clientWork.ts) and a Responses socket after its
 * sign-in. The dashboard and its sockets, health probes, pages, static files and refused sign-ins
 * never count, so an open dashboard page, or anyone who can reach the port, cannot hold an update
 * off. Background jobs pause on another count that takes every request (__trouteaiActivity,
 * src/lib/idleState.ts).
 *
 * Every HTTP request gets a ticket in WORK_TICKET_HEADER (a client's own copy is replaced), and
 * the pipeline hands the ticket of a signed-in client request to begin(). Its count ends once, at
 * the first "finish" or "close" of its response, so every way a request ends (answered, failed,
 * a stream cut by the client) ends it.
 *
 * Keep WORK_TICKET_HEADER in sync with src/server/authz/clientWork.ts (the TS side cannot import
 * this .mjs).
 */
export const WORK_TICKET_HEADER = "x-trouteai-work-ticket";

export function createClientWork(now = Date.now) {
  /** ticket → whether the pipeline counted it; only requests whose response is still open. */
  const open = new Map();
  let lastTicket = 0;
  const state = { inFlight: 0, lastRequestAt: 0, begin };

  function end() {
    state.inFlight--;
    state.lastRequestAt = now();
  }

  /** Counts the request with this ticket as a client's work, once; false for any other ticket. */
  function begin(ticket) {
    const key = String(ticket);
    if (open.get(key) !== false) return false;
    open.set(key, true);
    state.inFlight++;
    state.lastRequestAt = now();
    return true;
  }

  /** Gives the request its ticket; a count begun for it ends with its response. */
  function track(req, res) {
    const ticket = String(++lastTicket);
    req.headers[WORK_TICKET_HEADER] = ticket;
    open.set(ticket, false);
    let ended = false;
    const release = () => {
      if (ended) return;
      ended = true;
      const counted = open.get(ticket);
      open.delete(ticket);
      if (counted) end();
    };
    res.on("finish", release);
    res.on("close", release);
  }

  /** A signed-in socket: a client's work for as long as it stays open. */
  function hold(socket) {
    if (!socket || socket.destroyed) return false;
    state.inFlight++;
    state.lastRequestAt = now();
    socket.once("close", end);
    return true;
  }

  return { state, track, hold };
}
