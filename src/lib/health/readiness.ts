/**
 * Can the gateway answer a model request right now, without sending one?
 *
 * It can when the server is up, the database answers and at least one account is usable:
 * switched on, not in a terminal state (expired, banned, out of credits) and not waiting out a
 * limit. A caller that wants to know about one model or combo passes its name; a combo counts as
 * ready when one of its steps names a provider that has a usable account. Only counts and plain
 * reasons come out, never a name of an account or a key.
 *
 * It also says how busy the server is, so an updater can wait for a quiet moment: `inFlight` is the
 * client work open now and `idleMs` how long none has been open. Client work is a request on a
 * client API path that passed the API sign-in, and a Responses socket after its sign-in; the
 * dashboard and its sockets, health probes, pages, static files and refused sign-ins never count
 * (scripts/dev/client-work.mjs). The HTTP server keeps both on globalThis.__trouteaiClientWork;
 * where no HTTP server keeps them (an in-process script), the two fields are left out.
 */

export type ReadinessReason =
  | "ok"
  | "starting"
  | "stopping"
  | "database"
  | "no-accounts"
  | "all-accounts-unavailable"
  | "model-unavailable";

export interface ReadinessConnection {
  provider?: string | null;
  isActive?: boolean | null;
  testStatus?: string | null;
  rateLimitedUntil?: string | null;
}

export interface ReadinessInput {
  phase: "starting" | "ready" | "stopping";
  databaseAlive: boolean;
  connections: ReadinessConnection[];
  /** Providers one combo or model needs; undefined when the caller did not ask about one. */
  wantedProviders?: string[] | null;
  now?: number;
  /** The server's activity; undefined reads the process-wide counter, null leaves it out. */
  activity?: Activity | null;
}

export interface Activity {
  inFlight: number;
  idleMs: number;
}

export interface Readiness {
  ready: boolean;
  reason: ReadinessReason;
  usableAccounts: number;
  inFlight?: number;
  idleMs?: number;
}

interface ActivityCounter {
  inFlight?: unknown;
  lastRequestAt?: unknown;
}

function processStartedAt(now: number): number {
  return typeof process !== "undefined" && typeof process.uptime === "function"
    ? now - process.uptime() * 1000
    : now;
}

/**
 * The counts of the process-wide client-work counter, or null when no HTTP server keeps one. A
 * server with client work open has been idle for 0 ms; one that has had none since it started
 * has been idle since it started.
 */
export function readActivity(
  counter: ActivityCounter | null | undefined = (globalThis as { __trouteaiClientWork?: ActivityCounter })
    .__trouteaiClientWork,
  now: number = Date.now()
): Activity | null {
  if (!counter || typeof counter !== "object") return null;
  const open = Number(counter.inFlight);
  const last = Number(counter.lastRequestAt ?? 0);
  if (!Number.isFinite(open) || !Number.isFinite(last)) return null;
  const inFlight = Math.max(0, Math.trunc(open));
  const since = last > 0 ? last : processStartedAt(now);
  const idleMs = inFlight > 0 ? 0 : Math.max(0, Math.round(now - since));
  return { inFlight, idleMs };
}

const TERMINAL = new Set(["credits_exhausted", "banned", "expired"]);

export function isUsableConnection(c: ReadinessConnection, now = Date.now()): boolean {
  if (c.isActive === false) return false;
  if (TERMINAL.has(String(c.testStatus || "").trim().toLowerCase())) return false;
  if (c.rateLimitedUntil) {
    const until = Date.parse(String(c.rateLimitedUntil));
    if (Number.isFinite(until) && until > now) return false;
  }
  return true;
}

export function computeReadiness(input: ReadinessInput): Readiness {
  const activity =
    input.activity === undefined ? readActivity(undefined, input.now ?? Date.now()) : input.activity;
  const counts = activity ? { inFlight: activity.inFlight, idleMs: activity.idleMs } : {};
  return { ...readinessOf(input), ...counts };
}

function readinessOf(input: ReadinessInput): Readiness {
  const fail = (reason: ReadinessReason, usableAccounts = 0): Readiness => ({
    ready: false,
    reason,
    usableAccounts,
  });
  if (input.phase !== "ready") return fail(input.phase);
  if (!input.databaseAlive) return fail("database");
  if (input.connections.length === 0) return fail("no-accounts");
  const usable = input.connections.filter((c) => isUsableConnection(c, input.now));
  if (usable.length === 0) return fail("all-accounts-unavailable");
  if (input.wantedProviders) {
    const wanted = new Set(input.wantedProviders.map((p) => p.toLowerCase()));
    const match = usable.some((c) => wanted.has(String(c.provider || "").toLowerCase()));
    if (!match) return fail("model-unavailable", usable.length);
  }
  return { ready: true, reason: "ok", usableAccounts: usable.length };
}
