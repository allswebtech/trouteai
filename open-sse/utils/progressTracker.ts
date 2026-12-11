import { transformStreamWithCancel } from "./cancelableTransformStream.ts";
/**
 * Progress Tracker — Phase 9.3
 *
 * Emits SSE `event: progress` events during long streaming responses.
 * Opt-in via X-TRouteAI-Progress: true header.
 *
 * Progress events contain:
 *   { tokens_generated, elapsed_ms }
 *
 * @module utils/progressTracker
 */

const DEFAULT_INTERVAL_MS = 2000;

/**
 * Create a progress emitter for a streaming response.
 * Returns a TransformStream that injects progress events periodically.
 *
 * @param {object} options
 * @param {number} [options.intervalMs=2000] - Interval between events
 * @param {AbortSignal} [options.signal] - Abort signal for cancellation
 * @returns {TransformStream}
 */
export function createProgressTransform({
  intervalMs = DEFAULT_INTERVAL_MS,
  signal,
}: { intervalMs?: number; signal?: AbortSignal } = {}) {
  let tokenCount = 0;
  let startTime = Date.now();
  let intervalId;
  let writer;

  const encoder = new TextEncoder();
  // One decoder per stream, and the start of an unfinished line carried to the next chunk: a
  // `data: ` prefix cut between two chunks is still counted. Only the prefix decides, so no more
  // than its length is kept (a long line is never held in memory).
  const decoder = new TextDecoder();
  const PREFIX = "data: ";
  let pending = "";
  const countLines = (text: string, final: boolean) => {
    const lines = (pending + text).split("\n");
    pending = final ? "" : (lines.pop() ?? "").slice(0, PREFIX.length);
    tokenCount += lines.filter((l) => l.startsWith(PREFIX)).length;
  };

  return transformStreamWithCancel<Uint8Array, Uint8Array>(
    {
      start(controller) {
        writer = controller;
        startTime = Date.now();

        intervalId = setInterval(() => {
          if (signal?.aborted) {
            clearInterval(intervalId);
            return;
          }
          const progressEvent = `event: progress\ndata: ${JSON.stringify({
            tokens_generated: tokenCount,
            elapsed_ms: Date.now() - startTime,
          })}\n\n`;
          try {
            controller.enqueue(encoder.encode(progressEvent));
          } catch {
            // Stream closed
            clearInterval(intervalId);
          }
        }, intervalMs);

        // Clean up on abort
        signal?.addEventListener(
          "abort",
          () => {
            clearInterval(intervalId);
          },
          { once: true }
        );
      },

      transform(chunk, controller) {
        countLines(
          typeof chunk === "string"
            ? decoder.decode() + chunk
            : decoder.decode(chunk, { stream: true }),
          false
        );
        controller.enqueue(chunk);
      },

      flush() {
        clearInterval(intervalId);
        countLines(decoder.decode(), true);
        // Final progress event
        if (writer) {
          try {
            const finalEvent = `event: progress\ndata: ${JSON.stringify({
              tokens_generated: tokenCount,
              elapsed_ms: Date.now() - startTime,
              done: true,
            })}\n\n`;
            writer.enqueue(encoder.encode(finalEvent));
          } catch {
            // Stream already closed
          }
        }
      },

      cancel() {
        clearInterval(intervalId);
      },
    },
    { highWaterMark: 16384 },
    { highWaterMark: 16384 }
  );
}

/**
 * Check if client opted into progress tracking.
 * @param {Headers|object} headers
 * @returns {boolean}
 */
export function wantsProgress(headers) {
  if (!headers) return false;
  const get = typeof headers.get === "function" ? (k) => headers.get(k) : (k) => headers[k];
  return get("x-trouteai-progress") === "true";
}
