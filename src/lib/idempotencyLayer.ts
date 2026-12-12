/**
 * Idempotency Layer — Phase 9.2
 *
 * In-memory deduplication of requests with the same idempotency key.
 * If a request with the same key arrives within 5 seconds, returns
 * the cached response instead of making a new API call.
 *
 * Headers: X-Request-Id or Idempotency-Key
 *
 * @module lib/idempotencyLayer
 */

import { getCachedSettings } from "@/lib/db/readCache";
import { setIdleAwareInterval } from "@/lib/idleState";
import { estimateSizeFast } from "@trouteai/open-sse/utils/estimateSize.ts";

const DEFAULT_WINDOW_MS = 5000;
// A replay window longer than this keeps answers in memory for no retry that still makes sense.
const MAX_WINDOW_MS = 60 * 60 * 1000;
// Keys come from client headers; past this many live entries the oldest one goes first.
const MAX_ENTRIES = 10_000;
// With a window of up to an hour, answers must not pile up in memory: one answer larger than
// this is not kept for replay, and past the total the oldest answers go first.
const MAX_ENTRY_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;

/** @type {Map<string, { response: object, status: number, expiresAt: number, bytes: number }>} */
const idempotencyStore = new Map();
let storedBytes = 0;

function deleteEntry(key) {
  const entry = idempotencyStore.get(key);
  if (!entry) return;
  storedBytes -= entry.bytes;
  idempotencyStore.delete(key);
}

// Periodic cleanup every 30s
let cleanupInterval;

function ensureCleanup() {
  if (cleanupInterval) return;
  // Pauses while the server is idle: entries are only added by requests, and a read checks the
  // expiry itself.
  cleanupInterval = setIdleAwareInterval(
    "idempotency-sweep",
    () => {
      const now = Date.now();
      for (const [key, entry] of idempotencyStore) {
        if (now >= entry.expiresAt) {
          deleteEntry(key);
        }
      }
    },
    30000
  );
}

/**
 * Extract idempotency key from request headers.
 * @param {Headers|object} headers
 * @returns {string|null}
 */
export function getIdempotencyKey(headers) {
  if (!headers) return null;
  const get = typeof headers.get === "function" ? (k) => headers.get(k) : (k) => headers[k];
  return get("idempotency-key") || get("x-request-id") || null;
}

/**
 * Check if a response exists for the given idempotency key.
 * @param {string} key
 * @returns {{ response: object, status: number }|null}
 */
export function checkIdempotency(key) {
  if (!key) return null;
  const entry = idempotencyStore.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    deleteEntry(key);
    return null;
  }
  return { response: entry.response, status: entry.status };
}

/**
 * Save a response for idempotency dedup.
 * @param {string} key
 * @param {object} response - Response body to cache
 * @param {number} status - HTTP status code
 * @param {number} [windowMs=5000] - Dedup window in ms
 */
export function saveIdempotency(key, response, status, windowMs = DEFAULT_WINDOW_MS) {
  if (!key) return;
  // Re-insert so the Map order stays the save order, then drop the oldest past the caps.
  deleteEntry(key);
  const bytes = estimateSizeFast(response, MAX_ENTRY_BYTES);
  if (bytes > MAX_ENTRY_BYTES) return;
  ensureCleanup();
  while (
    idempotencyStore.size > 0 &&
    (idempotencyStore.size >= MAX_ENTRIES || storedBytes + bytes > MAX_TOTAL_BYTES)
  ) {
    const oldest = idempotencyStore.keys().next().value;
    if (oldest === undefined) break;
    deleteEntry(oldest);
  }
  idempotencyStore.set(key, {
    response,
    status,
    expiresAt: Date.now() + windowMs,
    bytes,
  });
  storedBytes += bytes;
}

/**
 * The replay window from the `idempotencyWindowMs` setting (Settings, Cache), at most one hour;
 * the 5 s default when it is unset, not a positive number, or the settings cannot be read. The
 * settings read is cached, so this is cheap on every save.
 */
export async function getIdempotencyWindowMs(): Promise<number> {
  try {
    const settings = await getCachedSettings();
    const configured = settings?.idempotencyWindowMs;
    if (typeof configured === "number" && Number.isFinite(configured) && configured > 0) {
      return Math.min(configured, MAX_WINDOW_MS);
    }
  } catch {
    // Fallback to default if settings unavailable
  }
  return DEFAULT_WINDOW_MS;
}

/**
 * Save a response for replay with the configured window. The settings are read only when there
 * is a key, and a failed read falls back to the default window.
 */
export async function saveIdempotencyWithConfiguredWindow(key, response, status) {
  if (!key) return;
  saveIdempotency(key, response, status, await getIdempotencyWindowMs());
}

/**
 * Get current idempotency store stats.
 */
export async function getIdempotencyStats() {
  return {
    activeKeys: idempotencyStore.size,
    storedBytes,
    windowMs: await getIdempotencyWindowMs(),
  };
}

/**
 * Clear all idempotency entries (for testing).
 */
export function clearIdempotency() {
  idempotencyStore.clear();
  storedBytes = 0;
}
