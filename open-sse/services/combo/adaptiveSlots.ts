/**
 * How many requests one account of a round-robin combo is sent at once, learned from what the
 * upstream takes.
 *
 * It starts at the floor (the combo's `concurrencyPerModel`). While requests wait for a full
 * account and no rate limit came from it for a spell, one more slot opens, up to the ceiling
 * (`concurrencyCeilingPerModel`). A rate limit from the upstream closes one slot again, never
 * under the floor, and the number that was refused is tried again only after a long spell: so
 * the count settles just under what the upstream takes, and probes one above it now and then.
 * A connection with its own `maxConcurrent` keeps that fixed number and is not tracked here.
 *
 * In memory only, no timer: it changes only when a request finds an account full or an
 * upstream refuses one.
 */

// A spell without a rate limit before one more slot opens while requests wait.
let growAfterMs = 10_000;
// How long a number of slots that was refused stays out of reach.
let retryRefusedAfterMs = 300_000;
// A bound on the number of accounts tracked, so a long-running server stays small.
const MAX_TRACKED = 2_000;

interface SlotState {
  limit: number;
  floor: number;
  ceiling: number;
  // When the count last changed (or was first used): the spell is counted from here.
  changedAt: number;
  // The lowest count the upstream refused lately, and when.
  refusedAt: number;
  refusedLevel: number | null;
}

const states = new Map<string, SlotState>();

function boundsOf(floor: number, ceiling: number | null | undefined): [number, number] {
  const low = Math.max(1, Math.floor(Number.isFinite(floor) ? floor : 1));
  const top = Number.isFinite(ceiling) ? Math.floor(ceiling as number) : low;
  return [low, Math.max(low, top)];
}

/**
 * The number of slots this account has now, between `floor` and `ceiling`. A ceiling at or
 * under the floor keeps the floor and stops tracking the account.
 */
export function slotLimit(key: string, floor: number, ceiling: number | null | undefined): number {
  const [low, top] = boundsOf(floor, ceiling);
  if (top === low) {
    states.delete(key);
    return low;
  }
  let state = states.get(key);
  if (!state) {
    if (states.size >= MAX_TRACKED) {
      const oldest = states.keys().next().value;
      if (oldest !== undefined) states.delete(oldest);
    }
    state = {
      limit: low,
      floor: low,
      ceiling: top,
      changedAt: Date.now(),
      refusedAt: 0,
      refusedLevel: null,
    };
    states.set(key, state);
  }
  if (state.floor !== low) {
    // A changed concurrencyPerModel starts the count again from it: what was learned above the
    // old start says nothing about the new one, and a lowered start must hold at once.
    state.limit = low;
    state.changedAt = Date.now();
    state.refusedLevel = null;
  }
  state.floor = low;
  state.ceiling = top;
  state.limit = Math.min(top, Math.max(low, state.limit));
  return state.limit;
}

/** The learned count of a tracked account, or `fallback` when it is not tracked. */
export function slotsNow(key: string, fallback: number): number {
  return states.get(key)?.limit ?? fallback;
}

/**
 * A request found this account full: one more slot opens when every slot is in use (not a
 * pause), the ceiling is not reached, and a spell passed without a rate limit or a change.
 * True when it opened one.
 */
export function growWhileWaiting(key: string, running: number, paused: boolean): boolean {
  const state = states.get(key);
  if (!state || paused) return false;
  if (state.limit >= state.ceiling || running < state.limit) return false;
  const now = Date.now();
  if (now - state.changedAt < growAfterMs) return false;
  if (
    state.refusedLevel !== null &&
    state.limit + 1 >= state.refusedLevel &&
    now - state.refusedAt < retryRefusedAfterMs
  ) {
    return false;
  }
  state.limit++;
  state.changedAt = now;
  return true;
}

/** The upstream refused this account for a rate: one slot fewer, never under the floor. */
export function shrinkAfterRateLimit(key: string): void {
  const state = states.get(key);
  if (!state) return;
  const now = Date.now();
  state.refusedLevel = state.limit;
  state.refusedAt = now;
  state.limit = Math.max(state.floor, state.limit - 1);
  state.changedAt = now;
}

/** For tests only: shorter spells, and a clean start. */
export function __setSlotSpellsForTests(spells: { growAfterMs?: number; retryAfterMs?: number }) {
  if (typeof spells.growAfterMs === "number") growAfterMs = spells.growAfterMs;
  if (typeof spells.retryAfterMs === "number") retryRefusedAfterMs = spells.retryAfterMs;
}

export function resetAdaptiveSlots(): void {
  states.clear();
  growAfterMs = 10_000;
  retryRefusedAfterMs = 300_000;
}
