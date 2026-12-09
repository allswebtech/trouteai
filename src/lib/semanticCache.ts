/**
 * Semantic Cache — Phase 9.1
 *
 * Caches LLM responses (temperature=0) to reduce cost and latency.
 * Supports both streaming and non-streaming requests: streaming responses
 * are cached after assembly; cache hits always return JSON.
 * Two-tier: in-memory LRU (fast) + SQLite (persistent across restarts).
 *
 * Cache key = SHA-256(model + normalized messages + temperature + top_p)
 * Bypass: X-TRouteAI-No-Cache: true
 *
 * @module lib/semanticCache
 */

import crypto from "crypto";
import { LRUCache } from "./cacheLayer";
import { getDbInstance } from "./db/core";
import { conversationSignatureFields } from "@trouteai/open-sse/utils/conversationSignatureFields";

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function toNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

// The table and its rows come from migration 136. This stays as a safety net for a database whose
// migrations could not run; both statements do nothing when the table is already there.
function ensureCacheMetricsTable() {
  try {
    const db = getDbInstance();
    db.prepare(
      `CREATE TABLE IF NOT EXISTS cache_metrics (
        key TEXT PRIMARY KEY,
        value INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`
    ).run();
    db.prepare(
      `INSERT OR IGNORE INTO cache_metrics (key, value) VALUES ('hits', 0), ('misses', 0), ('tokens_saved', 0)`
    ).run();
  } catch {
    // DB not available
  }
}

function incrementMetric(metric: "hits" | "misses" | "tokens_saved", amount = 1) {
  try {
    const db = getDbInstance();
    db.prepare(
      `UPDATE cache_metrics SET value = value + ?, updated_at = datetime('now') WHERE key = ?`
    ).run(amount, metric);
  } catch {
    // DB not available — fall back to in-memory
  }
}

function getMetricValue(metric: string): number {
  try {
    const db = getDbInstance();
    const row = db.prepare(`SELECT value FROM cache_metrics WHERE key = ?`).get(metric);
    return row ? toNumber(asRecord(row).value, 0) : 0;
  } catch {
    return 0;
  }
}

function getHeaderValue(
  headers: { get?: (name: string) => string | null } | Record<string, unknown> | null | undefined,
  name: string
): string | null {
  if (!headers) return null;

  if (typeof headers.get === "function") {
    return headers.get(name);
  }

  const needle = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== needle) continue;
    return typeof value === "string" ? value : null;
  }

  return null;
}

// ─── Singleton ─────────────────

let memoryCache: LRUCache | null = null;

function getMemoryCache() {
  if (!memoryCache) {
    memoryCache = new LRUCache({
      maxSize: parseInt(process.env.SEMANTIC_CACHE_MAX_SIZE || "50", 10),
      maxBytes: parseInt(process.env.SEMANTIC_CACHE_MAX_BYTES || String(2 * 1024 * 1024), 10),
      defaultTTL: parseInt(process.env.SEMANTIC_CACHE_TTL_MS || "1800000", 10),
    });
    ensureCacheMetricsTable();
  }
  return memoryCache;
}

/** Size, limits and hit counters of the in-memory semantic cache (the one requests use). */
export function getMemoryCacheStats(): ReturnType<LRUCache["getStats"]> {
  return getMemoryCache().getStats();
}

/** Drop the in-memory semantic cache without touching the `semantic_cache` table. */
export function clearMemoryCache(): void {
  getMemoryCache().clear();
}

// ─── Signature Generation ─────────────────

/**
 * Generate deterministic cache signature from request params.
 * @param {string} model
 * @param {Array} messages - Normalized messages array
 * @param {number} temperature
 * @param {number} topP
 * @param {string} [apiKeyId] - API key ID for per-key isolation (prevents cross-user cache hits)
 * @returns {string} hex signature
 */
export function generateSignature(
  model,
  conversation,
  temperature = 0,
  topP = 1,
  apiKeyId?: string
) {
  const payload = JSON.stringify({
    model,
    messages: normalizeConversation(conversation),
    temperature,
    top_p: topP,
  });
  const digest = crypto.createHash("sha256").update(payload).digest("hex");
  // Per-key cache isolation namespaces the signature with the apiKeyId as a
  // PLAINTEXT prefix instead of folding it into the digest. The apiKeyId is an internal
  // identifier used purely to namespace a deterministic cache key — not a stored
  // credential — so it must never flow into a hash (a salted/slow password hash would
  // also break the determinism the cache relies on). Keeping it out of the digest
  // preserves isolation + determinism and avoids the false-positive
  // CodeQL js/insufficient-password-hash on a cache signature.
  return apiKeyId ? `${apiKeyId}.${digest}` : digest;
}

function stringifyForSignature(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Normalize conversation items for consistent hashing.
 * Supports both Chat Completions `messages[]` and Responses API `input[]`.
 */
function normalizeConversation(conversation: unknown) {
  if (typeof conversation === "string") {
    return [{ role: "user", content: conversation }];
  }
  if (!Array.isArray(conversation)) return [];

  return conversation.map((item: Record<string, unknown>) => ({
    role: typeof item?.role === "string" && item.role.trim().length > 0 ? item.role : "user",
    content: stringifyForSignature(item?.content),
    ...conversationSignatureFields(item),
  }));
}

// ─── Cache Operations ─────────────────

/** A usable cost in USD, or null (not known, or not a finite non-negative number). */
function toCostUsd(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export type CachedResponseEntry = {
  response: unknown;
  tokensSaved: number;
  /** What the request that wrote the entry cost, or null when it was not known (older entries). */
  originalCostUsd: number | null;
  /** Served from the memory tier; SQLite's per-entry hit count is then left alone, as before. */
  fromMemory: boolean;
};

/**
 * Check if a cached response exists for the given signature.
 * Checks memory first, then SQLite.
 * @param {string} signature
 * @returns {object|null} Cached response or null
 */
export function getCachedResponse(signature) {
  const entry = getCachedResponseEntry(signature);
  return entry ? entry.response : null;
}

/**
 * The cached answer with what it saved, or null on a miss. Counts the miss; a found entry is
 * counted as a hit only with `countHit` (the default). A caller that may still decline the entry
 * passes false and calls recordSemanticCacheHit() or recordSemanticCacheMiss() itself.
 */
export function getCachedResponseEntry(
  signature: string,
  countHit = true
): CachedResponseEntry | null {
  // 1. Check memory cache
  const memResult = getMemoryCache().get(signature);
  if (memResult) {
    const entry: CachedResponseEntry = {
      response: memResult.response,
      tokensSaved: toNumber(memResult.tokensSaved, 0),
      originalCostUsd: toCostUsd(memResult.originalCostUsd),
      fromMemory: true,
    };
    if (countHit) recordSemanticCacheHit(signature, entry.tokensSaved, false);
    return entry;
  }

  // 2. Check SQLite
  try {
    const db = getDbInstance();
    const row = db
      .prepare(
        // expires_at is stored as ISO; compare against ISO now, not datetime('now').
        "SELECT response, tokens_saved, original_cost_usd FROM semantic_cache WHERE signature = ? AND expires_at > ?"
      )
      .get(signature, new Date().toISOString());

    if (row) {
      const record = asRecord(row);
      const responsePayload = typeof record.response === "string" ? record.response : null;
      if (!responsePayload) {
        incrementMetric("misses");
        return null;
      }
      const parsed = JSON.parse(responsePayload);
      const tokensSaved = toNumber(record.tokens_saved, 0);
      const originalCostUsd = toCostUsd(record.original_cost_usd);
      // Promote to memory cache
      getMemoryCache().set(signature, {
        response: parsed,
        tokensSaved,
        originalCostUsd,
      });
      if (countHit) recordSemanticCacheHit(signature, tokensSaved);
      return { response: parsed, tokensSaved, originalCostUsd, fromMemory: false };
    }
  } catch {
    // DB not available — fail open
  }

  incrementMetric("misses");
  return null;
}

/** Count a served hit: the counters, and the entry's own hit count in SQLite. */
export function recordSemanticCacheHit(signature: string, tokensSaved = 0, countInDb = true) {
  incrementMetric("hits");
  incrementMetric("tokens_saved", tokensSaved || 0);
  if (!countInDb) return;
  try {
    getDbInstance()
      .prepare("UPDATE semantic_cache SET hit_count = hit_count + 1 WHERE signature = ?")
      .run(signature);
  } catch {
    // DB not available
  }
}

/** Count a lookup that found an entry but did not serve it. */
export function recordSemanticCacheMiss() {
  incrementMetric("misses");
}

/**
 * Store a response in cache.
 * @param {string} signature
 * @param {string} model
 * @param {object} response - The API response to cache
 * @param {number} tokensSaved - Estimated tokens saved
 * @param {number} [ttlMs] - TTL in ms (default: 1 hour)
 * @param {number} [originalCostUsd] - What the request that produced the answer cost
 */
export function setCachedResponse(
  signature,
  model,
  response,
  tokensSaved = 0,
  ttlMs = 3600000,
  originalCostUsd?: number | null
) {
  const ttl = parseInt(process.env.SEMANTIC_CACHE_TTL_MS || String(ttlMs), 10);
  const costUsd = toCostUsd(originalCostUsd);

  // 1. Memory cache
  getMemoryCache().set(signature, { response, tokensSaved, originalCostUsd: costUsd }, ttl);

  // 2. SQLite
  try {
    const db = getDbInstance();
    const id = crypto.randomUUID();
    const promptHash = signature.slice(0, 16);
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + ttl).toISOString();

    db.prepare(
      `INSERT OR REPLACE INTO semantic_cache (id, signature, model, prompt_hash, response, tokens_saved, original_cost_usd, hit_count, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
    ).run(
      id,
      signature,
      model,
      promptHash,
      JSON.stringify(response),
      tokensSaved,
      costUsd,
      now,
      expiresAt
    );
  } catch {
    // DB write failed — cache still in memory
  }
}

/**
 * Invalidate cache entries by model name.
 * Useful when a model is updated/changed and cached responses are stale.
 * @param {string} model - Model name to invalidate (exact match)
 * @returns {number} Number of entries removed
 */
export function invalidateByModel(model: string): number {
  getMemoryCache().clear(); // Memory cache doesn't track model; full clear
  try {
    const db = getDbInstance();
    const result = db.prepare("DELETE FROM semantic_cache WHERE model = ?").run(model);
    return result.changes || 0;
  } catch {
    return 0;
  }
}

/**
 * Invalidate a single cache entry by its signature.
 * @param {string} signature - Cache signature to invalidate
 * @returns {boolean} Whether the entry was found and removed
 */
export function invalidateBySignature(signature: string): boolean {
  getMemoryCache().delete(signature);
  try {
    const db = getDbInstance();
    const result = db.prepare("DELETE FROM semantic_cache WHERE signature = ?").run(signature);
    return (result.changes || 0) > 0;
  } catch {
    return false;
  }
}

/**
 * Invalidate entries older than a given age.
 * @param {number} maxAgeMs - Maximum age in milliseconds
 * @returns {number} Number of entries removed
 */
export function invalidateStale(maxAgeMs: number): number {
  getMemoryCache().clear();
  try {
    const db = getDbInstance();
    const cutoff = new Date(Date.now() - maxAgeMs).toISOString();
    const result = db.prepare("DELETE FROM semantic_cache WHERE created_at < ?").run(cutoff);
    return result.changes || 0;
  } catch {
    return 0;
  }
}

/**
 * Clear all cache entries.
 */
export function clearCache(): number {
  getMemoryCache().clear();
  let removed = 0;
  try {
    const db = getDbInstance();
    const result = db.prepare("DELETE FROM semantic_cache").run();
    removed = result.changes || 0;
    db.prepare("UPDATE cache_metrics SET value = 0").run();
  } catch {
    // DB not available
  }
  return removed;
}

export function getCacheStats() {
  const memStats = getMemoryCache().getStats();
  let dbSize = 0;
  try {
    const db = getDbInstance();
    const row = db
      .prepare("SELECT COUNT(*) as count FROM semantic_cache WHERE expires_at > ?")
      .get(new Date().toISOString());
    dbSize = toNumber(asRecord(row).count, 0);
  } catch {
    // DB not available
  }

  const hits = getMetricValue("hits");
  const misses = getMetricValue("misses");
  const tokensSaved = getMetricValue("tokens_saved");
  const total = hits + misses;

  return {
    memoryEntries: memStats.size,
    dbEntries: dbSize,
    hits,
    misses,
    hitRate: total > 0 ? ((hits / total) * 100).toFixed(1) : "0.0",
    tokensSaved,
  };
}

/**
 * Check if a cached response can be served for this request.
 * Works for both streaming and non-streaming requests (cache hit returns JSON).
 * Requires explicit numeric `temperature: 0` — omitted temperature is NOT cached
 * because the provider default may be non-deterministic (e.g. random/creative tasks).
 */
export function isCacheableForRead(body, headers) {
  if ((getHeaderValue(headers, "x-trouteai-no-cache") || "").toLowerCase() === "true") {
    return false;
  }
  if (typeof body.temperature !== "number" || body.temperature !== 0) return false;
  return true;
}

/**
 * Check if a response should be stored in cache after completion.
 * Works for both streaming and non-streaming responses.
 * Requires explicit `temperature: 0` — omitted temperature is NOT cacheable
 * because the provider default may be non-deterministic.
 */
export function isCacheableForWrite(body, headers) {
  if ((getHeaderValue(headers, "x-trouteai-no-cache") || "").toLowerCase() === "true") {
    return false;
  }
  if (body.temperature !== 0) return false;
  return true;
}

// ─── What may be stored ─────────────────
//
// A stored answer is served for the whole TTL to every identical temperature-0 request, so only a
// complete, reusable answer may go in. Each guard below fails open the other way: a shape it does
// not know is "not known to be bad", so an unusual answer stays cacheable.

/**
 * Finish reasons that mean the answer is cut or blocked: the output-token limit (`length`, Claude
 * `max_tokens`) or a moderation block (`content_filter`, Claude `refusal`). A cut answer cached
 * once would come back mid-sentence on every retry; a false-positive block can clear when the
 * upstream is asked again, a cached one cannot.
 */
const TRUNCATED_FINISH_REASONS = new Set(["length", "max_tokens", "content_filter", "refusal"]);

/** Gemini `finishReason` values with the same meaning (cut by the limit, or blocked). */
const GEMINI_UNCACHEABLE_FINISH_REASONS = new Set([
  "MAX_TOKENS",
  "SAFETY",
  "RECITATION",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "LANGUAGE",
  "OTHER",
]);

function isTruncatedReason(reason: unknown): boolean {
  return typeof reason === "string" && TRUNCATED_FINISH_REASONS.has(reason);
}

function listOf(value: unknown): JsonRecord[] {
  return Array.isArray(value) ? value.map(asRecord) : [];
}

/**
 * True when the answer was cut by the output-token limit or blocked: a Chat choice with such a
 * `finish_reason`, a Claude `stop_reason`, a Responses answer whose `status` is not `completed`
 * (`incomplete`, `failed`, `cancelled`, `in_progress`), or a Gemini candidate stopped by its limit
 * or a safety filter.
 */
export function isTruncatedCompletion(response: unknown): boolean {
  const r = asRecord(response);
  if (listOf(r.choices).some((choice) => isTruncatedReason(choice.finish_reason))) return true;
  if (isTruncatedReason(r.stop_reason)) return true;
  if (typeof r.status === "string" && r.status !== "completed") return true;
  return listOf(r.candidates).some(
    (candidate) =>
      typeof candidate.finishReason === "string" &&
      GEMINI_UNCACHEABLE_FINISH_REASONS.has(candidate.finishReason)
  );
}

/**
 * True when the answer carries tool calls the client will run: OpenAI `tool_calls` /
 * `function_call`, Claude `tool_use` (and server tools), Responses `function_call` /
 * `custom_tool_call`, Gemini `functionCall`. A replayed tool call hands back a stale argument list
 * and skips the tool round trip, so such an answer is never stored.
 */
export function responseCarriesToolCalls(response: unknown): boolean {
  const r = asRecord(response);
  const fromChoices = listOf(r.choices).some((choice) => {
    const message = asRecord(choice.message ?? choice.delta);
    return (
      (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) ||
      !!message.function_call
    );
  });
  if (fromChoices) return true;
  const fromBlocks = listOf(r.content).some(
    (block) => block.type === "tool_use" || block.type === "server_tool_use"
  );
  if (fromBlocks) return true;
  const fromOutput = listOf(r.output).some(
    (item) => item.type === "function_call" || item.type === "custom_tool_call"
  );
  if (fromOutput) return true;
  return listOf(r.candidates).some((candidate) =>
    listOf(asRecord(candidate.content).parts).some((part) => !!part.functionCall)
  );
}

/**
 * The streaming store gets the answer the stream summary assembled. That summary keeps only the
 * last STREAM_TEXT_WINDOW_CHARS of the text and of the reasoning (`appendBoundedText` in
 * open-sse/utils/streamHelpers.ts), so a text that reached the window may have lost its start.
 * Keep the two numbers equal.
 */
export const STREAM_TEXT_WINDOW_CHARS = 64 * 1024;

function reachesStreamWindow(value: unknown): boolean {
  return typeof value === "string" && value.length >= STREAM_TEXT_WINDOW_CHARS;
}

/**
 * True when an assembled stream body is not the whole answer: a summary that marks dropped
 * events (`_truncated`) or a cut text (`_summary_text_tail`), a text or reasoning that reached the
 * summary window, or a cut / blocked finish as for a non-streamed answer.
 */
export function isTruncatedStreamBody(streamBody: unknown): boolean {
  if (!streamBody || typeof streamBody !== "object") return false;
  const body = streamBody as JsonRecord;
  if (body._truncated === true || body._summary_text_tail === true) return true;
  const cut = listOf(body.choices).some((choice) => {
    const message = asRecord(choice.message);
    return reachesStreamWindow(message.content) || reachesStreamWindow(message.reasoning_content);
  });
  return cut || isTruncatedCompletion(body);
}

function pushText(value: unknown, parts: string[]): void {
  if (typeof value === "string" && value.length > 0) parts.push(value);
}

function pushPartTexts(content: unknown, parts: string[]): void {
  if (typeof content === "string") {
    pushText(content, parts);
    return;
  }
  for (const part of listOf(content)) pushText(part.text, parts);
}

/** The answer text of a Chat, Claude Messages or Responses body, joined with spaces. */
export function extractCompletionText(response: unknown): string {
  const r = asRecord(response);
  const parts: string[] = [];
  for (const choice of listOf(r.choices)) {
    pushText(choice.text, parts);
    pushPartTexts(asRecord(choice.message).content, parts);
  }
  if (parts.length === 0) pushPartTexts(r.content, parts);
  if (parts.length === 0) {
    for (const item of listOf(r.output)) pushPartTexts(item.content, parts);
  }
  return parts.join(" ");
}

/**
 * Upstream notices sent as a normal 200 answer: a client or model version that is no longer
 * supported, or a model that was retired. Each gap is bounded, so a match costs at most a fixed
 * look-ahead per candidate word (no backtracking blow-up).
 */
export const UPSTREAM_REFUSAL_OR_UNAVAILABLE_PATTERNS = [
  /\bthis version of [a-z0-9_-]+ is no longer supported\b/i,
  /\bno longer supported\b[\s\S]{0,100}?\b(?:update|version|latest|ide|client)\b/i,
  /\b(?:update|version|latest|ide|client)\b[\s\S]{0,100}?\bno longer supported\b/i,
  /\bplease update (?:to the latest version|your (?:ide|client|extension|version))\b/i,
  /\bhas reached (?:its |the )?end.?of.?life\b/i,
  /\bmodels?\b[\s\S]{0,40}?\b(?:deprecated|retired|discontinued|decommissioned|no longer (?:available|supported))\b/i,
  /\b(?:deprecated|retired|discontinued|decommissioned|no longer (?:available|supported))\b[\s\S]{0,40}?\bmodels?\b/i,
];

/**
 * Such notices are a sentence or two. A long answer that only talks about deprecated models is a
 * real answer, so the text patterns are tried on short answers only; this also keeps the scan off
 * long answers.
 */
const NOTICE_TEXT_MAX_CHARS = 2000;

function hasRefusalText(value: JsonRecord): boolean {
  return typeof value.refusal === "string" && value.refusal.trim().length > 0;
}

/**
 * True when the answer is an upstream refusal, a content filter block, or a notice that the
 * client or model is no longer supported, sent with HTTP 200. Such an answer is never stored, so
 * the next identical request asks the upstream again.
 */
export function isRefusalOrUnavailableCompletion(response: unknown): boolean {
  const r = asRecord(response);
  const refusedChoice = listOf(r.choices).some(
    (choice) =>
      choice.finish_reason === "content_filter" ||
      hasRefusalText(choice) ||
      hasRefusalText(asRecord(choice.message))
  );
  if (refusedChoice || r.stop_reason === "refusal") return true;
  const refusedOutput = listOf(r.output).some((item) =>
    listOf(item.content).some((part) => part.type === "refusal" || hasRefusalText(part))
  );
  if (refusedOutput) return true;
  const text = extractCompletionText(r);
  if (text === "" || text.length > NOTICE_TEXT_MAX_CHARS) return false;
  return UPSTREAM_REFUSAL_OR_UNAVAILABLE_PATTERNS.some((pattern) => pattern.test(text));
}
