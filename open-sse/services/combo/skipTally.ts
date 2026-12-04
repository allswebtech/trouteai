/**
 * Why a combo could not send a request to any of its targets: how many were skipped because their
 * accounts are cooling down (and when the first is free again), and how many for another reason
 * (used up, switched off, not allowed for the key, no credentials). The combo's answer then says
 * which, in plain words; before, every case was told as "all upstream accounts are inactive".
 */
export type ComboSkipTally = { cooling: number; other: number; firstFreeInMs: number | null };

export function newComboSkipTally(): ComboSkipTally {
  return { cooling: 0, other: 0, firstFreeInMs: null };
}

/** A target skipped while its account cools down; `remainingMs` when the end is known. */
export function noteCoolingSkip(tally: ComboSkipTally, remainingMs?: number | null): void {
  tally.cooling++;
  const ms = Number(remainingMs);
  if (Number.isFinite(ms) && ms > 0 && (tally.firstFreeInMs === null || ms < tally.firstFreeInMs)) {
    tally.firstFreeInMs = ms;
  }
}

/** A target skipped for another reason. */
export function noteOtherSkip(tally: ComboSkipTally): void {
  tally.other++;
}

const seconds = (ms: number) => Math.max(1, Math.ceil(ms / 1000));

/** The sentence of the 503 when no target could be asked. */
export function noFreeAccountMessage(tally: ComboSkipTally): string {
  const prefix = "Service temporarily unavailable";
  const freeAgain =
    tally.firstFreeInMs !== null
      ? `the first is free again in ${seconds(tally.firstFreeInMs)} s`
      : "when the first is free again is not known";
  if (tally.cooling > 0 && tally.other === 0) {
    return `${prefix}: every account for this request is cooling down after its limits; ${freeAgain}`;
  }
  if (tally.cooling > 0) {
    return (
      `${prefix}: no account can take this request now: ${tally.cooling} cooling down (${freeAgain}), ` +
      `${tally.other} used up, switched off, not allowed for this key or without credentials`
    );
  }
  return `${prefix}: no account can take this request now (used up, switched off, not allowed for this key or without credentials)`;
}
