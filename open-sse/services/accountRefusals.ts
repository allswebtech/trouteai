import { handleRequestRejectedFailure } from "../handlers/chatCore/requestRejectedFailure.ts";

/**
 * Evidence against an account that refuses what other accounts answer. When one account refused
 * a request with no output and another account of the same provider and model answered the same
 * request, that is one piece of evidence against the refusing account for that model. Three
 * pieces within ten minutes reach the existing request-rejected ladder (a model-scoped cooldown
 * of 5, 15, then 60 minutes, shown in health and on the account, never switched off), and the
 * count starts again. An answer from the account on that model clears its count.
 *
 * A healthy account's chance refusal (borderline content another sample answers) does not repeat
 * three times in ten minutes for one model; an account that refuses everything does in seconds.
 * In memory: a restart forgets the evidence, never anything the operator has to undo.
 */
export const ACCOUNT_REFUSAL_WINDOW_MS = 10 * 60 * 1000;
export const ACCOUNT_REFUSAL_THRESHOLD = 3;
/** At most this many account and model pairs are tracked; the oldest goes first. */
export const ACCOUNT_REFUSAL_MAX_KEYS = 2000;
export const ACCOUNT_REFUSAL_MESSAGE = `Refused ${ACCOUNT_REFUSAL_THRESHOLD} requests in 10 minutes that another account answered`;

const evidence = new Map<string, number[]>();
let clock: () => number = () => Date.now();

const keyOf = (connectionId: string, model: string) => `${connectionId}|${model}`;

/**
 * One piece of evidence against `connectionId` on `model`. True when it reaches the threshold
 * within the window; the count then starts again.
 */
export function noteAccountRefusal(connectionId: string, model: string, now = clock()): boolean {
  const key = keyOf(connectionId, model);
  const times = (evidence.get(key) ?? []).filter((t) => now - t < ACCOUNT_REFUSAL_WINDOW_MS);
  times.push(now);
  evidence.delete(key);
  if (times.length >= ACCOUNT_REFUSAL_THRESHOLD) return true;
  evidence.set(key, times);
  while (evidence.size > ACCOUNT_REFUSAL_MAX_KEYS) {
    const oldest = evidence.keys().next().value;
    if (oldest === undefined) break;
    evidence.delete(oldest);
  }
  return false;
}

/** The account answered on this model: its evidence is forgotten. */
export function clearAccountRefusals(connectionId: string, model: string): void {
  evidence.delete(keyOf(connectionId, model));
}

/**
 * After an answer from `answeringConnectionId`: one piece of evidence against every other account
 * in `refusedConnectionIds` (they refused this request with no output on the same provider and
 * model), the request-rejected cooldown for one that reaches the threshold, and the answering
 * account's count cleared.
 */
export async function noteRefusalsAnsweredElsewhere(params: {
  provider: string;
  model: string;
  answeringConnectionId: string | null | undefined;
  refusedConnectionIds: readonly string[];
  log?: { warn?: (tag: string, msg: string) => void } | null;
}): Promise<void> {
  const { provider, model, answeringConnectionId, refusedConnectionIds, log } = params;
  if (!provider || !model) return;
  if (answeringConnectionId) clearAccountRefusals(answeringConnectionId, model);
  for (const connectionId of refusedConnectionIds) {
    if (!connectionId || connectionId === answeringConnectionId) continue;
    if (!noteAccountRefusal(connectionId, model)) continue;
    log?.warn?.(
      "COMBO",
      `${provider}/${model} on account ${connectionId.slice(0, 8)}: ${ACCOUNT_REFUSAL_MESSAGE}`
    );
    try {
      await handleRequestRejectedFailure({
        connectionId,
        provider,
        targetModel: model,
        statusCode: 200,
        message: ACCOUNT_REFUSAL_MESSAGE,
      });
    } catch {
      // Best effort: the answer the client gets never depends on this.
    }
  }
}

/** Test hooks. */
export function resetAccountRefusals(): void {
  evidence.clear();
}
export function setAccountRefusalClock(next: (() => number) | null): void {
  clock = next ?? (() => Date.now());
}
export function accountRefusalKeyCount(): number {
  return evidence.size;
}
