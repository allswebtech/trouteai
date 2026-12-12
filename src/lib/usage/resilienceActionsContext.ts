/**
 * Re-export shim for the attempt-scoped resilience store.
 *
 * The implementation lives in `open-sse/utils/resilienceActionsContext.ts` so the engine
 * (`open-sse/`) does not import from `src/` — the boundary ratchet forbids new
 * open-sse → src edges. App modules keep importing this path.
 */
export * from "@trouteai/open-sse/utils/resilienceActionsContext.ts";
