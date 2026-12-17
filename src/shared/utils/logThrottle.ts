/**
 * Say a repeating state once instead of on every request.
 *
 * The key names the state (for example provider + account + kind of problem). It is worth a
 * warning the first time it is seen and then at most once per interval while it lasts; the caller
 * logs the repeats in between at debug, so a verbose log still has them. A changed state is a new
 * key and warns at once. Keeping the state in the key, not next to it, means two lookups that
 * alternate between two states (two API keys, two models) do not warn on every switch.
 *
 * The map is capped: when it is full, the key that warned longest ago is dropped, which at worst
 * lets that key warn once more. No timer runs; entries are only replaced or evicted.
 */
export interface LogThrottle {
  /** True when this key should be logged at warn now. */
  shouldWarn(key: string, nowMs?: number): boolean;
  clear(): void;
  readonly size: number;
}

export interface LogThrottleOptions {
  /** How long a key stays quiet after a warning. Default 10 minutes. */
  intervalMs?: number;
  /** Most keys kept at once. Default 512. */
  maxKeys?: number;
}

const DEFAULT_INTERVAL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_KEYS = 512;

export function createLogThrottle(options: LogThrottleOptions = {}): LogThrottle {
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const maxKeys = Math.max(1, options.maxKeys ?? DEFAULT_MAX_KEYS);
  // Insertion order is the order of the last warning, so the first key is the oldest one.
  const lastWarnedAt = new Map<string, number>();

  return {
    shouldWarn(key, nowMs = Date.now()) {
      const last = lastWarnedAt.get(key);
      if (last !== undefined && nowMs - last < intervalMs) return false;
      lastWarnedAt.delete(key);
      if (lastWarnedAt.size >= maxKeys) {
        const oldest = lastWarnedAt.keys().next().value;
        if (oldest !== undefined) lastWarnedAt.delete(oldest);
      }
      lastWarnedAt.set(key, nowMs);
      return true;
    },
    clear() {
      lastWarnedAt.clear();
    },
    get size() {
      return lastWarnedAt.size;
    },
  };
}
