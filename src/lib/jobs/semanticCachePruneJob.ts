import { pruneSemanticCache } from "../db/semanticCache";
import { cancelPausedJob, runUnlessIdle, setIdleAwareInterval } from "@/lib/idleState";
import { getSemanticCachePruneConfig } from "./semanticCachePruneConfig";

let stopTimer: (() => void) | null = null;
let startupTimer: NodeJS.Timeout | null = null;
let running = false;

/**
 * Prunes expired rows and rows over the size cap. The timer stops while the server is idle (no
 * request, so the cache does not grow) and starts again on the next request. Returns false when
 * pruning is off (interval 0).
 */
export function startSemanticCachePruneJob(prune = pruneSemanticCache): boolean {
  if (stopTimer) return true;
  const config = getSemanticCachePruneConfig();
  if (config.intervalMs === 0) return false;

  const run = async () => {
    if (running) return;
    running = true;
    try {
      const { expiredDeleted, capDeleted } = await prune(config);
      if (expiredDeleted + capDeleted > 0) {
        console.log(`[SemanticCache] pruned expired=${expiredDeleted} cap=${capDeleted}`);
      }
    } catch (error) {
      console.error("[SemanticCache] Prune job failed:", error);
    } finally {
      running = false;
    }
  };

  startupTimer = setTimeout(() => {
    startupTimer = null;
    runUnlessIdle("semantic-cache-prune-startup", run);
  }, 1000);
  startupTimer.unref?.();
  stopTimer = setIdleAwareInterval("semantic-cache-prune", () => void run(), config.intervalMs);
  return true;
}

/** Cancel pending timers; an in-flight bounded pass finishes without allowing overlap. */
export function stopSemanticCachePruneJob() {
  if (startupTimer) clearTimeout(startupTimer);
  cancelPausedJob("semantic-cache-prune-startup");
  stopTimer?.();
  startupTimer = null;
  stopTimer = null;
}
