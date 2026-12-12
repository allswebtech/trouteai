/**
 * The "answer retired model names with their successor" switch (setting
 * `answerRetiredModelsWithSuccessor`, off when never stored). A leaf with no imports, so the
 * client-safe alias tables (modelCanonicalization.ts) and the deprecation table
 * (modelDeprecation.ts) read one value without pulling in the routing graph.
 *
 * The switch lives on globalThis: Next.js builds separate module graphs for the boot hook and
 * the routes, and both must see one value.
 */
const SUCCESSORS_GLOBAL_KEY = "__trouteai_retiredModelSuccessors__";
const _successorStore = globalThis as unknown as Record<string, boolean | undefined>;

/** Set from the stored setting `answerRetiredModelsWithSuccessor`. */
export function setRetiredModelSuccessorsEnabled(enabled: boolean): void {
  _successorStore[SUCCESSORS_GLOBAL_KEY] = enabled === true;
}

export function isRetiredModelSuccessorsEnabled(): boolean {
  return _successorStore[SUCCESSORS_GLOBAL_KEY] === true;
}
