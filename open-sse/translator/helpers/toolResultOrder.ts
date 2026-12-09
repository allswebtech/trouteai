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
 * else the first unanswered call anywhere (a result sent before its call). Marks the call
 * answered; undefined when every call already has one.
 */
export function claimToolCallSlot<O>(
  slots: ToolCallSlot<O>[] | undefined,
  position: number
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
  chosen ??= slots.find((slot) => !slot.answered);
  if (chosen) chosen.answered = true;
  return chosen;
}

/**
 * Every tool result moved right after the assistant turn that issued its call, in that turn's
 * call order (a reused call id pairs per turn, see claimToolCallSlot); a result whose id matches
 * no call is dropped, and of two results for one call the first stays.
 */
export function regroupToolResults<T>(items: T[], shape: ToolTurnShape<T>): T[] {
  // tool call id -> every call with that id, in order.
  const slotsByCallId = new Map<string, ToolCallSlot<number>[]>();
  items.forEach((item, idx) => {
    const ids = shape.callIds(item);
    if (!ids) return;
    for (const id of ids) {
      if (!id) continue;
      const key = String(id);
      const slot = { owner: idx, position: idx, answered: false };
      const slots = slotsByCallId.get(key);
      if (slots) slots.push(slot);
      else slotsByCallId.set(key, [slot]);
    }
  });

  // Results per assistant index, keyed by call id.
  const resultsByAssistant = new Map<number, Map<string, T>>();
  items.forEach((item, idx) => {
    if (!shape.isResult(item)) return;
    const callId = String(shape.resultId(item) ?? "");
    const slot = callId ? claimToolCallSlot(slotsByCallId.get(callId), idx) : undefined;
    if (!slot) return; // orphan, or every call with this id is answered -> drop
    let group = resultsByAssistant.get(slot.owner);
    if (!group) {
      group = new Map();
      resultsByAssistant.set(slot.owner, group);
    }
    if (!group.has(callId)) group.set(callId, item);
  });

  // Rebuild: keep the other turns in order; attach each assistant turn's results
  // immediately after it, ordered by its own calls.
  const out: T[] = [];
  items.forEach((item, idx) => {
    if (shape.isResult(item)) return; // moved into its assistant's group
    out.push(item);
    const ids = shape.callIds(item);
    if (ids) {
      const group = resultsByAssistant.get(idx);
      if (group) {
        for (const id of ids) {
          const result = id ? group.get(String(id)) : undefined;
          if (result) out.push(result);
        }
      }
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
