/**
 * Where the results of a tool turn go: right after the assistant turn whose tool calls issued
 * them, in the order of its calls, with a placeholder for a call that got no result. Claude Code
 * can send the results of parallel tool calls in separate user turns with text between them, and
 * the upstreams reject a result that does not follow its call. Shared by the Claude -> OpenAI and
 * Claude -> Kiro translators, which hold the turns in their own shapes.
 */
/**
 * The result a tool call gets when the client sent none (the person pressed Stop, or the
 * conversation ends on the call): a failed result, for an upstream that takes a failure mark
 * (Kiro's status "error", accepted and understood by the real service).
 */
export const INTERRUPTED_TOOL_RESULT = "The tool call was interrupted before it returned a result.";

export type ToolTurnShape<T> = {
  /** The tool-call ids of an assistant turn with tool calls, else null. */
  callIds: (item: T) => unknown[] | null;
  /** A tool result. */
  isResult: (item: T) => boolean;
  /** The call id a tool result answers. */
  resultId: (item: T) => unknown;
};

/** One tool call with a given id: the turn that made it and whether a result answers it yet. */
export type ToolCallSlot<O> = { owner: O; position: number; answered: boolean };

/**
 * The call a result at `position` answers, among the calls that share its id (in the order they
 * were made). A call id is only unique within one assistant turn (agent sessions reuse
 * `call_0`-style ids across turns), so the result takes the latest turn before it that still has
 * a call with no result (its own turn, even when an earlier turn's result was compacted away),
 * and in that turn the first such call (one turn that repeats an id is answered in call order);
 * else the first unanswered call anywhere (a result sent before its call; not with
 * `earlierOnly`). Marks the call answered; undefined when every call already has one.
 */
export function claimToolCallSlot<O>(
  slots: ToolCallSlot<O>[] | undefined,
  position: number,
  opts: { earlierOnly?: boolean } = {}
): ToolCallSlot<O> | undefined {
  if (!slots) return undefined;
  let chosen: ToolCallSlot<O> | undefined;
  for (let k = slots.length - 1; k >= 0; k--) {
    if (!slots[k].answered && slots[k].position < position) {
      chosen = slots[k];
      for (let j = k - 1; j >= 0 && slots[j].position === chosen.position; j--) {
        if (!slots[j].answered) chosen = slots[j];
      }
      break;
    }
  }
  if (!opts.earlierOnly) chosen ??= slots.find((slot) => !slot.answered);
  if (chosen) chosen.answered = true;
  return chosen;
}

/**
 * Every tool result moved right after the assistant turn that issued its call, in that turn's
 * call order (a reused call id pairs per turn, see claimToolCallSlot); a result whose id matches
 * no call is dropped. Of two results for one call, the one that follows the call stays (the
 * first of those): results that follow a call with their id are paired first, and a result sent
 * before its call is used only when no later result answers that call, so a stray early copy
 * never takes a later turn's call from that turn's own result. A turn that repeats an id keeps
 * one result per call, in call order.
 */
export function regroupToolResults<T>(items: T[], shape: ToolTurnShape<T>): T[] {
  type Slot = ToolCallSlot<number> & { result?: T };
  // tool call id -> every call with that id, in order; and each assistant turn's calls in order.
  const slotsByCallId = new Map<string, Slot[]>();
  const slotsByTurn = new Map<number, Array<Slot | null>>();
  items.forEach((item, idx) => {
    const ids = shape.callIds(item);
    if (!ids) return;
    const turnSlots: Array<Slot | null> = [];
    for (const id of ids) {
      if (!id) {
        turnSlots.push(null);
        continue;
      }
      const key = String(id);
      const slot: Slot = { owner: idx, position: idx, answered: false };
      turnSlots.push(slot);
      const slots = slotsByCallId.get(key);
      if (slots) slots.push(slot);
      else slotsByCallId.set(key, [slot]);
    }
    slotsByTurn.set(idx, turnSlots);
  });

  const unpaired: number[] = [];
  const claim = (idx: number, earlierOnly: boolean): boolean => {
    const callId = String(shape.resultId(items[idx]) ?? "");
    const slot = callId
      ? (claimToolCallSlot(slotsByCallId.get(callId), idx, { earlierOnly }) as Slot | undefined)
      : undefined;
    if (slot) slot.result = items[idx];
    return !!slot;
  };
  items.forEach((item, idx) => {
    if (shape.isResult(item) && !claim(idx, true)) unpaired.push(idx);
  });
  // A result sent before its call, or one more than its turn has calls: drop it when no call
  // with its id is left open.
  for (const idx of unpaired) claim(idx, false);

  // Rebuild: keep the other turns in order; attach each assistant turn's results
  // immediately after it, ordered by its own calls.
  const out: T[] = [];
  items.forEach((item, idx) => {
    if (shape.isResult(item)) return; // moved into its assistant's group
    out.push(item);
    for (const slot of slotsByTurn.get(idx) ?? []) {
      if (slot?.result !== undefined) out.push(slot.result);
    }
  });
  return out;
}

/**
 * A placeholder result (made by `placeholder`) for every call of an assistant turn that the
 * results right after it do not answer, inserted after those results. Changes `items` in place.
 */
export function fillMissingToolResults<T>(
  items: T[],
  shape: ToolTurnShape<T>,
  placeholder: (callId: unknown) => T
): void {
  for (let i = 0; i < items.length; i++) {
    const ids = shape.callIds(items[i]);
    if (!ids || ids.length === 0) continue;

    // The results that IMMEDIATELY follow this assistant turn
    const respondedIds = new Set<unknown>();
    let insertPosition = i + 1;
    for (let j = i + 1; j < items.length; j++) {
      const next = items[j];
      if (shape.isResult(next) && shape.resultId(next)) {
        respondedIds.add(shape.resultId(next));
        insertPosition = j + 1;
      } else {
        break;
      }
    }

    const missingIds = ids.filter((id) => !respondedIds.has(id));
    if (missingIds.length > 0) {
      const missing = missingIds.map(placeholder);
      items.splice(insertPosition, 0, ...missing);
      i = insertPosition + missing.length - 1;
    }
  }
}
