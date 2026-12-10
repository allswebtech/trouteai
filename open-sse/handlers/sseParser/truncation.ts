/**
 * Whether a buffered upstream stream was cut, shared by the buffered-SSE parsers.
 *
 * An event stream buffered for a NON-streaming client can close before its format's terminal
 * signal. The parsers used to fall back to a finished default (`finish_reason: "stop"`, Claude
 * `stop_reason: "end_turn"`, Responses status `in_progress` -> chat `stop`), so the client got a
 * clean stop on a partial answer. A turn that produced output but never reached its terminal
 * signal is reported as cut short instead, with the values a length cut already uses, so every
 * consumer (finish_reason checks, the Responses `incomplete` mapping, Claude `max_tokens`)
 * understands it.
 *
 * Terminal signals per format (anything else is a cut stream):
 * - OpenAI chat chunks: any `choices[0].finish_reason`, or a `data: [DONE]` line.
 * - Claude message events: `message_stop`, a `message_delta` with a `stop_reason`, or
 *   `data: [DONE]` (some relays add it).
 * - Gemini / Antigravity: a candidate `finishReason`, or `data: [DONE]`.
 * - OpenAI Responses: a `response.completed|done|incomplete|failed|cancelled` event or a settled
 *   snapshot status. `[DONE]` alone is not terminal there: Responses streams end with
 *   `response.completed`, and wrappers add `[DONE]` on close however the upstream ended.
 */

/** OpenAI chat / Gemini (as chat.completion) finish_reason for a cut turn. */
export const TRUNCATED_STREAM_FINISH_REASON = "length";

/** Claude stop_reason for a cut turn (maps to OpenAI `length`). */
export const TRUNCATED_STREAM_CLAUDE_STOP_REASON = "max_tokens";

/** Responses `incomplete_details.reason` for a cut turn (maps to OpenAI `length`). */
export const TRUNCATED_STREAM_RESPONSES_INCOMPLETE_REASON = "max_output_tokens";

const DONE = "[DONE]";

/**
 * True when the raw SSE body has a `data: [DONE]` line. Looks only at the lines that hold the
 * marker text, without splitting the whole body.
 */
export function hasSseDoneMarker(rawSSE: unknown): boolean {
  const text = typeof rawSSE === "string" ? rawSSE : String(rawSSE || "");
  let at = text.indexOf(DONE);
  while (at !== -1) {
    const start = text.lastIndexOf("\n", at) + 1;
    let end = text.indexOf("\n", at);
    if (end === -1) end = text.length;
    const line = text.slice(start, end).trim();
    if (line.startsWith("data:") && line.slice(5).trim() === DONE) return true;
    // One look per line, however often the line mentions the marker.
    at = text.indexOf(DONE, end);
  }
  return false;
}
