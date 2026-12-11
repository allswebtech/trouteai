/**
 * Request Deduplication Service
 *
 * Deduplicates **concurrent** identical requests to the same upstream.
 * Inspired by ClawRouter's dedup.ts (BlockRunAI / github.com/BlockRunAI/ClawRouter).
 *
 * IMPORTANT: In-memory only — does NOT persist across restarts and does NOT
 * work across multiple process instances (no cross-instance dedup).
 */

import { createHash } from "node:crypto";
import type { ModelServiceTierSelection } from "../utils/modelServiceTier.ts";

const MAX_INFLIGHT = 1000;

export interface DedupConfig {
  enabled: boolean;
  maxTemperatureForDedup: number;
  timeoutMs: number;
}

export const DEFAULT_DEDUP_CONFIG: DedupConfig = {
  enabled: true,
  maxTemperatureForDedup: 0.1,
  timeoutMs: 60_000,
};

export interface DedupResult<T> {
  result: T;
  wasDeduplicated: boolean;
  hash: string;
}

const inflight = new Map<string, Promise<unknown>>();

// Fields that do not change the answer. Every other field is part of the hash: a field left
// out (a Responses `input`, a Claude `system`, Gemini `contents`, `stop`) let two different
// questions share one answer, so one client got the answer to another client's question.
const HASH_EXCLUDED_FIELDS = new Set(["stream", "user", "metadata"]);

/**
 * Compute a deterministic hash for a request body: every field except stream, user and
 * metadata, in sorted key order. It is called on the translated body, so whatever shape the
 * target format produced (messages, contents, input, a Cloud Code or Kiro envelope) is covered.
 *
 * `tenantId` (the calling API key and connection) namespaces the hash. Dedup shares ONE upstream
 * call, and so one response, between everyone landing on the same hash: without it two API keys
 * sending the same request joined one in-flight call, answered with the first key's connection
 * and policy and billed to it. It is a plain prefix, not digest input: an internal namespace,
 * not a credential. Omitting it keeps the un-namespaced hash (keyless local installs).
 *
 * `trustedContext` is what the server decided about the request outside its body (the model it
 * came in as, the resolved thinking effort, the service tier); two requests with the same body
 * but a different decision must not share an answer either.
 *
 * A lookup key, not a password hash: a KDF would break the determinism dedup depends on.
 */
export function computeRequestHash(
  requestBody: unknown,
  tenantId?: string | null,
  trustedContext?: {
    originModel?: string | null;
    resolvedThinkingEffort?: string | null;
    defaultThinkingEffort?: string | null;
    modelServiceTier?: ModelServiceTierSelection;
  }
): string {
  const body = (requestBody ?? {}) as Record<string, unknown>;
  const canonical: Record<string, unknown> = {};
  for (const key of Object.keys(body).sort()) {
    if (!HASH_EXCLUDED_FIELDS.has(key)) canonical[key] = body[key];
  }
  const hashed =
    trustedContext === undefined
      ? canonical
      : {
          body: canonical,
          trustedContext: {
            originModel: trustedContext.originModel ?? null,
            resolvedThinkingEffort: trustedContext.resolvedThinkingEffort ?? null,
            defaultThinkingEffort: trustedContext.defaultThinkingEffort ?? null,
            modelServiceTier: trustedContext.modelServiceTier,
          },
        };
  const digest = createHash("sha256").update(JSON.stringify(hashed)).digest("hex").slice(0, 16);
  return tenantId ? `${tenantId}.${digest}` : digest;
}

/** Determine whether a request should be deduplicated */
export function shouldDeduplicate(
  requestBody: unknown,
  config: DedupConfig = DEFAULT_DEDUP_CONFIG
): boolean {
  if (!config.enabled) return false;
  const body = requestBody as Record<string, unknown>;
  if (body.stream === true) return false;
  const temperature = typeof body.temperature === "number" ? body.temperature : 1.0;
  if (temperature > config.maxTemperatureForDedup) return false;
  return true;
}

/**
 * Execute a request with deduplication.
 * Concurrent identical requests share one upstream call.
 */
export async function deduplicate<T>(
  hash: string,
  fn: () => Promise<T>,
  config: DedupConfig = DEFAULT_DEDUP_CONFIG
): Promise<DedupResult<T>> {
  if (!config.enabled) {
    return { result: await fn(), wasDeduplicated: false, hash };
  }

  const existing = inflight.get(hash);
  if (existing) {
    const result = (await existing) as T;
    return { result, wasDeduplicated: true, hash };
  }

  if (inflight.size >= MAX_INFLIGHT) {
    const oldestKey = inflight.keys().next().value;
    if (oldestKey !== undefined) inflight.delete(oldestKey);
  }

  // Defer fn until the shared promise is registered so synchronous re-entry
  // sees this request. The initiator and every follower await the same promise;
  // a separate rejected shadow promise would be unhandled when there are no followers.
  const sharedPromise = Promise.resolve().then(fn);
  inflight.set(hash, sharedPromise as Promise<unknown>);

  const timer = setTimeout(() => {
    if (inflight.get(hash) === sharedPromise) inflight.delete(hash);
  }, config.timeoutMs);

  try {
    const result = await sharedPromise;
    return { result, wasDeduplicated: false, hash };
  } finally {
    clearTimeout(timer);
    if (inflight.get(hash) === sharedPromise) inflight.delete(hash);
  }
}

export function getInflightCount(): number {
  return inflight.size;
}
export function getInflightHashes(): string[] {
  return [...inflight.keys()];
}
export function clearInflight(): void {
  inflight.clear();
}
