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

/**
 * Every tool result moved right after the assistant turn that issued its call (the first one
 * with that id), in that turn's call order; a result whose id matches no call is dropped, and of
 * two results for one call the first stays.
 */
export function regroupToolResults<T>(items: T[], shape: ToolTurnShape<T>): T[] {
  // tool call id -> index of the assistant turn that issued it (first wins).
  const callIdToAssistant = new Map<string, number>();
  items.forEach((item, idx) => {
    const ids = shape.callIds(item);
    if (!ids) return;
    for (const id of ids) {
      if (id && !callIdToAssistant.has(String(id))) {
        callIdToAssistant.set(String(id), idx);
      }
    }
  });

  // Results per assistant index, keyed by call id (first result wins).
  const resultsByAssistant = new Map<number, Map<string, T>>();
  for (const item of items) {
    if (!shape.isResult(item)) continue;
    const callId = String(shape.resultId(item) ?? "");
    const assistantIdx = callIdToAssistant.get(callId);
    if (assistantIdx === undefined) continue; // orphan -> drop
    let group = resultsByAssistant.get(assistantIdx);
    if (!group) {
      group = new Map();
      resultsByAssistant.set(assistantIdx, group);
    }
    if (!group.has(callId)) group.set(callId, item);
  }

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
