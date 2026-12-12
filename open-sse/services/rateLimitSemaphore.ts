/**
 * Rate-Limit Semaphore
 *
 * Per-model concurrency limiter with FIFO queue for round-robin combo strategy.
 * When a model is at max concurrency, requests wait in a queue instead of failing.
 * When a model hits rate-limits, it's temporarily paused and queued requests wait.
 *
 * All state is in-memory — resets on server restart.
 */

interface QueueItem {
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ModelGate {
  running: number;
  max: number;
  queue: QueueItem[];
  rateLimitedUntil: number | null;
  /** Pending cooldown drain timeouts, tracked so resetAll() can clear them. */
  cooldownTimers?: ReturnType<typeof setTimeout>[];
}

interface AcquireOptions {
  maxConcurrency?: number;
  timeoutMs?: number;
  /**
   * Maximum number of requests allowed to wait in the per-model queue. When
   * the queue is already this deep, a new acquire rejects immediately with
   * `SEMAPHORE_QUEUE_FULL` instead of waiting, so the round-robin combo loop cascades
   * to the next member right away (0 = never queue → fail over immediately). Omitted /
   * negative keeps the historical unbounded-queue behavior.
   */
  maxQueueSize?: number;
}

interface RateLimitStatsEntry {
  running: number;
  queued: number;
  max: number;
  rateLimitedUntil: string | null;
}

/** @type {Map<string, ModelGate>} */
const gates = new Map<string, ModelGate>();

/**
 * Get or create gate for a model
 * @param {string} modelStr
 * @param {number} maxConcurrency
 * @returns {ModelGate}
 */
function getGate(modelStr: string, maxConcurrency = 3): ModelGate {
  if (!gates.has(modelStr)) {
    gates.set(modelStr, {
      running: 0,
      max: maxConcurrency,
      queue: [],
      rateLimitedUntil: null,
      cooldownTimers: [],
    });
  }
  const gate = gates.get(modelStr)!;
  // Update max if config changed
  gate.max = maxConcurrency;
  return gate;
}

/**
 * Check if a model is currently rate-limited
 * @param {ModelGate} gate
 * @returns {boolean}
 */
function isRateLimited(gate: ModelGate): boolean {
  if (!gate.rateLimitedUntil) return false;
  if (Date.now() >= gate.rateLimitedUntil) {
    gate.rateLimitedUntil = null;
    return false;
  }
  return true;
}

// A gate may be dropped only when nothing runs, nothing waits and no pause is set: a dropped
// gate would come back without its pause and let new requests through it.
function isIdle(gate: ModelGate): boolean {
  return gate.running === 0 && gate.queue.length === 0 && !isRateLimited(gate);
}

/**
 * Try to drain queued requests when slots become available
 * @param {string} modelStr
 */
function drainQueue(modelStr: string): void {
  const gate = gates.get(modelStr);
  if (!gate) return;

  while (gate.queue.length > 0 && gate.running < gate.max && !isRateLimited(gate)) {
    const next = gate.queue.shift();
    if (!next) break;
    clearTimeout(next.timer);
    gate.running++;
    next.resolve(createReleaseFn(modelStr));
  }

  if (isIdle(gate)) {
    gates.delete(modelStr);
  }
}

/**
 * Create a release function for a slot
 * @param {string} modelStr
 * @returns {Function}
 */
function createReleaseFn(modelStr: string): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const gate = gates.get(modelStr);
    if (gate && gate.running > 0) {
      gate.running--;
      if (isIdle(gate)) {
        gates.delete(modelStr);
      } else {
        drainQueue(modelStr);
      }
      notifySlotFree(modelStr);
    }
  };
}

// Listeners told when a slot of a gate may have become free (a release or the end of a
// rate-limit pause). The combo fair queue uses this to hand the slot to its first waiter.
const slotFreeListeners = new Set<(modelStr: string) => void>();

function notifySlotFree(modelStr: string): void {
  for (const listener of slotFreeListeners) {
    try {
      listener(modelStr);
    } catch {
      /* a listener never breaks a release */
    }
  }
}

export function onSlotFree(listener: (modelStr: string) => void): () => void {
  slotFreeListeners.add(listener);
  return () => slotFreeListeners.delete(listener);
}

/**
 * Take a slot only when one is free right now (no wait, no queue). Returns the release
 * function, or null when the gate is full, paused, or has its own waiters.
 */
export function tryAcquire(modelStr: string, maxConcurrency = 3): (() => void) | null {
  const gate = getGate(modelStr, maxConcurrency);
  if (gate.queue.length === 0 && gate.running < gate.max && !isRateLimited(gate)) {
    gate.running++;
    return createReleaseFn(modelStr);
  }
  if (isIdle(gate)) gates.delete(modelStr);
  return null;
}

/** True while a gate's slots are paused after a failed answer, without creating it. */
export function isPaused(modelStr: string): boolean {
  const gate = gates.get(modelStr);
  return !!gate && isRateLimited(gate);
}

/** When a gate's pause ends (ms since the epoch), or null when it is not paused. */
export function pausedUntil(modelStr: string): number | null {
  const gate = gates.get(modelStr);
  return gate && isRateLimited(gate) ? gate.rateLimitedUntil : null;
}

/** How many slots of a gate are in use, without creating it. */
export function runningCount(modelStr: string): number {
  return gates.get(modelStr)?.running ?? 0;
}

/**
 * Acquire a concurrency slot for a model.
 * If slots are available and model is not rate-limited, resolves immediately.
 * Otherwise waits in a FIFO queue until a slot opens or timeout expires.
 *
 * @param {string} modelStr - The model identifier
 * @param {Object} [options]
 * @param {number} [options.maxConcurrency=3] - Max concurrent requests for this model
 * @param {number} [options.timeoutMs=30000] - Max wait time in queue
 * @param {number} [options.maxQueueSize] - Max queued waiters before SEMAPHORE_QUEUE_FULL
 * @returns {Promise<Function>} Release function — MUST be called when done
 * @throws {Error} If queue timeout expires ("SEMAPHORE_TIMEOUT") or the queue is full ("SEMAPHORE_QUEUE_FULL")
 */
export function acquire(
  modelStr: string,
  { maxConcurrency = 3, timeoutMs = 30000, maxQueueSize }: AcquireOptions = {}
): Promise<() => void> {
  const gate = getGate(modelStr, maxConcurrency);

  // Fast path: slot available and not rate-limited
  if (gate.running < gate.max && !isRateLimited(gate)) {
    gate.running++;
    return Promise.resolve(createReleaseFn(modelStr));
  }

  // Bounded queue — once the queue is full, fail fast so the round-robin combo
  // cascades to the next member immediately instead of deep-queueing for up to timeoutMs.
  if (typeof maxQueueSize === "number" && maxQueueSize >= 0 && gate.queue.length >= maxQueueSize) {
    const err = new Error(`Semaphore queue full (${maxQueueSize}) for ${modelStr}`) as Error & {
      code?: string;
    };
    err.code = "SEMAPHORE_QUEUE_FULL";
    // Drop a freshly-created idle gate so we don't leak an empty entry.
    if (isIdle(gate)) gates.delete(modelStr);
    return Promise.reject(err);
  }

  // Slow path: enqueue and wait
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      // Remove from queue on timeout
      const idx = gate.queue.findIndex((item) => item.timer === timer);
      if (idx !== -1) gate.queue.splice(idx, 1);
      const err = new Error(`Semaphore timeout after ${timeoutMs}ms for ${modelStr}`) as Error & {
        code?: string;
      };
      err.code = "SEMAPHORE_TIMEOUT";
      reject(err);
    }, timeoutMs);

    gate.queue.push({ resolve, reject, timer });
  });
}

/**
 * Mark a model as rate-limited for a given duration.
 * Existing running requests continue, but new acquisitions are blocked
 * until the cooldown expires. After expiry, the queue drains automatically.
 * If the model is already cooling, the limit extends to the later expiry —
 * a shorter cooldown never shortens it.
 *
 * @param {string} modelStr - The model identifier
 * @param {number} cooldownMs - How long to block (milliseconds)
 */
export function markRateLimited(modelStr: string, cooldownMs: number): void {
  // Keep the limit the gate was acquired with. getGate() writes its argument into
  // gate.max, so the bare default here would reset a configured limit to 3 and the
  // post-cooldown drain would release that many queued requests at once.
  const gate = getGate(modelStr, gates.get(modelStr)?.max);
  // A shorter cooldown must not shorten an active limit — keep the later expiry.
  gate.rateLimitedUntil = Math.max(gate.rateLimitedUntil ?? 0, Date.now() + cooldownMs);

  // Schedule drain after cooldown expires and track timer for cleanup
  const timer = setTimeout(() => {
    if (gate.rateLimitedUntil && Date.now() >= gate.rateLimitedUntil) {
      gate.rateLimitedUntil = null;
      drainQueue(modelStr);
      notifySlotFree(modelStr);
    }
    // Remove from tracking after execution
    if (gate.cooldownTimers) {
      const idx = gate.cooldownTimers.indexOf(timer);
      if (idx >= 0) gate.cooldownTimers.splice(idx, 1);
    }
  }, cooldownMs + 50); // +50ms buffer
  // A long cooldown must not keep the process alive on its own.
  timer.unref?.();
  gate.cooldownTimers?.push(timer);
}

/**
 * Get stats for all tracked models (for monitoring/UI).
 * Pass a prefix to return only gates in one namespace, such as `combo:`.
 * @returns {Object} Map of modelStr → { running, queued, max, rateLimitedUntil }
 */
export function getStats(prefix?: string): Record<string, RateLimitStatsEntry> {
  const stats: Record<string, RateLimitStatsEntry> = {};
  for (const [model, gate] of gates) {
    if (prefix && !model.startsWith(prefix)) continue;
    stats[model] = {
      running: gate.running,
      queued: gate.queue.length,
      max: gate.max,
      rateLimitedUntil: gate.rateLimitedUntil
        ? new Date(gate.rateLimitedUntil).toISOString()
        : null,
    };
  }
  return stats;
}

/**
 * Reset all gates (for testing)
 */
export function resetAll(): void {
  for (const [, gate] of gates) {
    for (const item of gate.queue) {
      clearTimeout(item.timer);
      item.reject(new Error("Semaphore reset"));
    }
    // Clear all cooldown timers
    if (gate.cooldownTimers) {
      for (const timer of gate.cooldownTimers) {
        clearTimeout(timer);
      }
    }
  }
  gates.clear();
}
