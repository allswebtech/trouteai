/**
 * One fair queue per combo.
 *
 * A request that finds every usable slot of a combo taken waits here for the FIRST slot that
 * frees on any of its targets, up to a wait budget. Waiters are served by priority
 * (interactive, then normal, then background). Within one priority the clients take turns:
 * first the API keys, then the conversations of one key, then first come, first served; so
 * thirty waiting requests of one key or one conversation do not put another one's single
 * request behind them all. A freed slot is handed straight to the waiter, so a request that
 * arrives later cannot take it first. With free slots nobody waits and the order changes
 * nothing.
 */
import * as semaphore from "../rateLimitSemaphore.ts";
import { growWhileWaiting, slotsNow } from "./adaptiveSlots.ts";

export type RequestPriority = "interactive" | "normal" | "background";

const RANK: Record<RequestPriority, number> = { interactive: 0, normal: 1, background: 2 };

export function parseRequestPriority(value: unknown): RequestPriority {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return text === "interactive" || text === "background" ? text : "normal";
}

/**
 * The priority a request waits with: its x-trouteai-priority header when that names a priority,
 * otherwise the default of its API key, otherwise normal. A header with another value does not
 * count, so it cannot lift a "background" key to normal.
 */
export function resolveRequestPriority(
  header: string | null | undefined,
  keyDefault: unknown
): RequestPriority {
  const text = typeof header === "string" ? header.trim().toLowerCase() : "";
  if (text === "interactive" || text === "normal" || text === "background") return text;
  return parseRequestPriority(keyDefault);
}

export interface SlotKey {
  key: string;
  max: number;
}

export interface SlotGrant {
  key: string;
  release: () => void;
}

// Both arms name `reason` and `position`: this workspace compiles without strictNullChecks,
// where `granted: null` does not narrow the union, so a field only one arm has cannot be read.
export type WaitResult =
  | { granted: SlotGrant; reason?: undefined; position?: undefined }
  | { granted: null; reason: "timeout" | "aborted"; position: number };

/** Who a waiting request belongs to: its API key, and its conversation where that is known. */
export interface WaitClient {
  key?: string | null;
  conversation?: string | null;
}

interface Waiter {
  rank: number;
  seq: number;
  resume: boolean;
  client: string;
  // The request's conversation, or an id of its own when none is known (never written down).
  conversation: string;
  ownConversation: boolean;
  keys: Map<string, number>;
  settle: (result: WaitResult) => void;
}

// Turns taken while a combo has waiters (start-time fair queueing): `served` is the turn each
// client starts its next request at, `round` the turn last served. A client that comes new
// starts at the round, not at zero, so it cannot jump ahead of everybody for its whole backlog.
interface Turns {
  round: number;
  served: Map<string, number>;
}
interface ComboTurns {
  clients: Map<number, Turns>; // per priority
  conversations: Map<string, Turns>; // per priority and client
}

const queues = new Map<string, Waiter[]>();
const turnsByCombo = new Map<string, ComboTurns>();
let nextSeq = 0;
let listening = false;
// Small bound per list of turns; entries at or under the round say nothing and are dropped.
const MAX_TURN_ENTRIES = 1_000;

function startOf(turns: Turns | undefined, id: string): number {
  if (!turns) return 0;
  return Math.max(turns.round, turns.served.get(id) ?? turns.round);
}

function takeTurn(turns: Turns, id: string): void {
  const start = startOf(turns, id);
  turns.served.set(id, start + 1);
  turns.round = Math.max(turns.round, start);
  if (turns.served.size > MAX_TURN_ENTRIES) {
    for (const [other, next] of turns.served) if (next <= turns.round) turns.served.delete(other);
  }
}

function noteServed(comboName: string, waiter: Waiter): void {
  if (waiter.resume) return;
  let combo = turnsByCombo.get(comboName);
  if (!combo) {
    combo = { clients: new Map(), conversations: new Map() };
    turnsByCombo.set(comboName, combo);
  }
  const fresh = (): Turns => ({ round: 0, served: new Map() });
  let clients = combo.clients.get(waiter.rank);
  if (!clients) combo.clients.set(waiter.rank, (clients = fresh()));
  takeTurn(clients, waiter.client);
  if (waiter.ownConversation) return;
  const group = `${waiter.rank}\u0000${waiter.client}`;
  let conversations = combo.conversations.get(group);
  if (!conversations) combo.conversations.set(group, (conversations = fresh()));
  takeTurn(conversations, waiter.conversation);
}

// The order waiters are served in: priority; a request that gave its slot back for a short
// wait first; then the turn of its client, where the client's turns go to its conversations in
// turn; then arrival.
function ordered(comboName: string, queue: Waiter[]): Waiter[] {
  const combo = turnsByCombo.get(comboName);
  const turn = new Map<Waiter, number>();
  const groups = new Map<string, Waiter[]>();
  for (const waiter of queue) {
    if (waiter.resume) continue;
    const group = `${waiter.rank}\u0000${waiter.client}`;
    const members = groups.get(group);
    if (members) members.push(waiter);
    else groups.set(group, [waiter]);
  }
  for (const [group, members] of groups) {
    const first = members[0];
    const clientStart = startOf(combo?.clients.get(first.rank), first.client);
    const conversations = combo?.conversations.get(group);
    const counts = new Map<string, number>();
    members
      .sort((a, b) => a.seq - b.seq)
      .map((waiter) => {
        const nth = counts.get(waiter.conversation) ?? 0;
        counts.set(waiter.conversation, nth + 1);
        return { waiter, at: startOf(conversations, waiter.conversation) + nth };
      })
      .sort((a, b) => a.at - b.at || a.waiter.seq - b.waiter.seq)
      .forEach(({ waiter }, nth) => turn.set(waiter, clientStart + nth));
  }
  return [...queue].sort(
    (a, b) =>
      a.rank - b.rank ||
      Number(b.resume) - Number(a.resume) ||
      (turn.get(a) ?? 0) - (turn.get(b) ?? 0) ||
      a.seq - b.seq
  );
}

function removeWaiter(comboName: string, waiter: Waiter): number {
  const queue = queues.get(comboName);
  if (!queue) return 0;
  const position = ordered(comboName, queue).indexOf(waiter) + 1;
  const index = queue.indexOf(waiter);
  if (index !== -1) queue.splice(index, 1);
  if (queue.length === 0) {
    queues.delete(comboName);
    turnsByCombo.delete(comboName);
  }
  return position;
}

// Hands free slots of `freedKey` to waiters, first in order first, while the gate has room:
// the end of a rate-limit pause can free several slots at once.
// The count an account has may have grown or shrunk since a waiter came (adaptiveSlots.ts).
// While waiters are left for a full account, it may open one more slot and hand that out too.
// The order is worked out again after each grant: the client served moves back in its turn.
function handOut(freedKey: string): void {
  for (const comboName of [...queues.keys()]) {
    for (;;) {
      const queue = queues.get(comboName);
      if (!queue) break;
      const waiter = ordered(comboName, queue).find((w) => w.keys.has(freedKey));
      if (!waiter) break;
      const max = waiter.keys.get(freedKey) as number;
      let release = semaphore.tryAcquire(freedKey, slotsNow(freedKey, max));
      if (
        !release &&
        growWhileWaiting(freedKey, semaphore.runningCount(freedKey), semaphore.isPaused(freedKey))
      ) {
        release = semaphore.tryAcquire(freedKey, slotsNow(freedKey, max));
      }
      if (!release) return;
      noteServed(comboName, waiter);
      removeWaiter(comboName, waiter);
      waiter.settle({ granted: { key: freedKey, release } });
    }
  }
}

function ensureListening(): void {
  if (listening) return;
  listening = true;
  semaphore.onSlotFree(handOut);
}

/** Takes a free slot on the first key that has one, without waiting. */
export function tryTakeAny(keys: SlotKey[]): SlotGrant | null {
  for (const { key, max } of keys) {
    const release = semaphore.tryAcquire(key, slotsNow(key, max));
    if (release) return { key, release };
  }
  return null;
}

/**
 * Waits for the first slot that frees on any of `keys`. Ends at `deadlineMs` (a time stamp)
 * or at once when `signal` aborts: a request whose client left is taken out of the queue.
 */
export function waitForSlot(
  comboName: string,
  keys: SlotKey[],
  opts: {
    priority: RequestPriority;
    deadlineMs: number;
    signal?: AbortSignal | null;
    // A request that had a slot and gave it back for a short wait (its account cooling down)
    // takes its turn again ahead of the waiters of its own priority.
    resume?: boolean;
    // Whose request this is: its API key and conversation, where known.
    client?: WaitClient | null;
  }
): Promise<WaitResult> {
  ensureListening();
  if (opts.signal?.aborted) {
    return Promise.resolve({ granted: null, reason: "aborted", position: 0 });
  }
  const taken = tryTakeAny(keys);
  if (taken) return Promise.resolve({ granted: taken });

  return new Promise<WaitResult>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;
    const seq = nextSeq++;
    const conversation = opts.client?.conversation || "";
    const waiter: Waiter = {
      rank: RANK[opts.priority],
      seq: opts.resume ? -seq : seq,
      resume: !!opts.resume,
      // Requests without a key share one client; their conversations take turns inside it.
      client: opts.client?.key || "",
      conversation: conversation || `\u0000${seq}`,
      ownConversation: !conversation,
      keys: new Map(keys.map((k) => [k.key, k.max])),
      settle: (result) => {
        if (timer) clearTimeout(timer);
        if (onAbort) opts.signal?.removeEventListener("abort", onAbort);
        resolve(result);
      },
    };
    const queue = queues.get(comboName) ?? [];
    queue.push(waiter);
    queues.set(comboName, queue);

    timer = setTimeout(
      () => {
        const position = removeWaiter(comboName, waiter);
        waiter.settle({ granted: null, reason: "timeout", position });
      },
      Math.max(0, opts.deadlineMs - Date.now())
    );
    onAbort = () => {
      const position = removeWaiter(comboName, waiter);
      waiter.settle({ granted: null, reason: "aborted", position });
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function waitingCount(comboName: string): number {
  return queues.get(comboName)?.length ?? 0;
}

// Which account each combo slot key belongs to, and the slots it had when last used, so the
// cost view can show a combo account's live slots and waiting count. Bounded.
const slotOwners = new Map<string, { connectionId: string; max: number }>();
const MAX_SLOT_OWNERS = 2_000;

export function noteSlotOwner(key: string, connectionId: string | null | undefined, max: number) {
  if (!connectionId) return;
  slotOwners.delete(key);
  if (slotOwners.size >= MAX_SLOT_OWNERS) {
    const oldest = slotOwners.keys().next().value;
    if (oldest !== undefined) slotOwners.delete(oldest);
  }
  slotOwners.set(key, { connectionId, max });
}

/**
 * Per account used by a round-robin combo: requests in its combo slots, its slots now, and the
 * requests waiting in a combo queue that this account could serve (a request that may take any
 * of three accounts counts on each of them).
 */
export function comboSlotsByAccount(): Map<
  string,
  { inFlight: number; slots: number; waiting: number }
> {
  const out = new Map<string, { inFlight: number; slots: number; waiting: number }>();
  for (const [key, owner] of slotOwners) {
    const row = out.get(owner.connectionId) ?? { inFlight: 0, slots: 0, waiting: 0 };
    row.inFlight += semaphore.runningCount(key);
    row.slots += slotsNow(key, owner.max);
    out.set(owner.connectionId, row);
  }
  for (const queue of queues.values()) {
    for (const waiter of queue) {
      const accounts = new Set<string>();
      for (const key of waiter.keys.keys()) {
        const owner = slotOwners.get(key);
        if (owner) accounts.add(owner.connectionId);
      }
      for (const id of accounts) {
        const row = out.get(id);
        if (row) row.waiting++;
      }
    }
  }
  return out;
}

// Recent average time a request holds a slot, per combo, for the Retry-After estimate.
const averageHoldMs = new Map<string, number>();
const DEFAULT_HOLD_MS = 10_000;
// The longest Retry-After the busy answer names. Claude Code asks again (up to ten times) after
// a 429 whose Retry-After is 60 s or less, and ends the turn at once above that; a client that
// comes back early waits in the queue again, which is better than giving up.
export const MAX_BUSY_RETRY_AFTER_SECONDS = 55;

export function recordSlotHold(comboName: string, heldMs: number): void {
  if (!Number.isFinite(heldMs) || heldMs < 0) return;
  const previous = averageHoldMs.get(comboName);
  averageHoldMs.set(
    comboName,
    previous === undefined ? heldMs : Math.round(previous * 0.8 + heldMs * 0.2)
  );
}

/**
 * Whole seconds until this waiter can expect a slot: position x average hold / slots, at most
 * MAX_BUSY_RETRY_AFTER_SECONDS.
 */
export function estimateRetryAfterSeconds(
  comboName: string,
  position: number,
  totalSlots: number
): number {
  const hold = averageHoldMs.get(comboName) ?? DEFAULT_HOLD_MS;
  const seconds = (Math.max(1, position) * hold) / Math.max(1, totalSlots) / 1000;
  return Math.min(MAX_BUSY_RETRY_AFTER_SECONDS, Math.max(1, Math.ceil(seconds)));
}

/** What holds the slots of a combo when a request gives up waiting. */
export interface BusySlots {
  inUse: number;
  // Free slots of accounts paused after a rate limit, and for how long still.
  paused: number;
  pausedForMs: number | null;
  // Slots of accounts at their own limit (a rate limit, a lock, a cooldown), on how many
  // accounts, and how long until the first of them takes requests again.
  limited?: number;
  limitedAccounts?: number;
  limitedForMs?: number | null;
  // Slots of accounts that cannot take this request now (an error, used up, switched off).
  out?: number;
  outAccounts?: number;
}

const is = (n: number) => (n === 1 ? "is" : "are");

// "for 40 s more" for a near end, the time of day for a far one, and the date too when it is
// not today or tomorrow morning.
function forHowLong(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  if (ms <= 120_000) return ` for ${Math.max(1, Math.ceil(ms / 1000))} s more`;
  const at = new Date(Date.now() + ms).toISOString();
  return ms < 20 * 3_600_000
    ? ` until ${at.slice(11, 16)} UTC`
    : ` until ${at.slice(0, 10)} ${at.slice(11, 16)} UTC`;
}

/**
 * The 429 a request gets when the wait budget ran out: the gateway is busy, no usage limit.
 * `totalSlots` counts every account of the combo this request had. `waitedMs` is how long
 * this request waited inside the gateway.
 */
export function busyResponse(
  comboName: string,
  totalSlots: number,
  waiting: number,
  retryAfterSec: number,
  waitedMs?: number,
  // What holds the slots. Without it every slot counts as in use.
  slots?: BusySlots
): Response {
  const waited =
    typeof waitedMs === "number" && waitedMs >= 0
      ? `waited ${Math.max(1, Math.round(waitedMs / 1000))} s; `
      : "";
  const paused = slots?.paused ?? 0;
  const limited = slots?.limited ?? 0;
  const out = slots?.out ?? 0;
  const parts: string[] = [];
  if (!slots || paused + limited + out === 0) {
    parts.push(`all ${totalSlots} slots of combo '${comboName}' are in use`);
  } else {
    parts.push(
      `${slots.inUse} of the ${totalSlots} slots of combo '${comboName}' ${is(slots.inUse)} in use`
    );
    if (paused > 0) {
      parts.push(
        `${paused} ${is(paused)} paused after a rate limit${forHowLong(slots.pausedForMs)}`
      );
    }
    if (limited > 0) {
      const where =
        (slots.limitedAccounts ?? 1) === 1
          ? "an account at its own limit"
          : "accounts at their own limit";
      parts.push(`${limited} ${is(limited)} on ${where}${forHowLong(slots.limitedForMs)}`);
    }
    if (out > 0) {
      const where =
        (slots.outAccounts ?? 1) === 1
          ? "an account that cannot take this request now"
          : "accounts that cannot take this request now";
      parts.push(`${out} ${is(out)} on ${where}`);
    }
  }
  const held = parts.join(", ");
  const message =
    `The gateway is busy: ${held} and ` +
    `${waiting} requests are waiting; ${waited}try again in ${retryAfterSec} seconds`;
  return new Response(
    JSON.stringify({ error: { message, type: "rate_limit_error", code: "gateway_busy" } }),
    {
      status: 429,
      headers: { "Content-Type": "application/json", "Retry-After": String(retryAfterSec) },
    }
  );
}

/** For tests only. */
export function resetFairQueues(): void {
  for (const [comboName, queue] of [...queues]) {
    for (const waiter of [...queue]) {
      removeWaiter(comboName, waiter);
      waiter.settle({ granted: null, reason: "aborted", position: 0 });
    }
  }
  averageHoldMs.clear();
  turnsByCombo.clear();
  slotOwners.clear();
}
