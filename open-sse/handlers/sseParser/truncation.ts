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

/**
 * Parsed bodies that carry the cut-stream verdict. A WeakSet, so the marker never reaches a
 * serialized response body and dies with the object. It tells a cut stream apart from a
 * `length` / `max_tokens` / `incomplete` the upstream sent itself, which a client sees the same
 * way, so a combo can fail over on a cut stream.
 */
const truncatedStreamBodies = new WeakSet<object>();

/**
 * Tag `body` (a parser result) as the product of a stream cut before its terminal signal.
 * `cut: false` leaves it untagged, so parsers can pass their verdict straight through.
 */
export function markTruncatedStreamBody<T>(body: T, cut = true): T {
  if (cut && body && typeof body === "object") truncatedStreamBodies.add(body);
  return body;
}

/** True when `body` was produced from a stream cut before its terminal signal. */
export function isTruncatedStreamBody(body: unknown): boolean {
  return !!body && typeof body === "object" && truncatedStreamBodies.has(body);
}

/**
 * True when a buffered tool call's accumulated `arguments` is a complete JSON object. Function
 * call arguments are always a JSON object, so a cut in the middle of the call leaves text that
 * fails to parse or is empty. Empty text counts as complete only when the upstream closed the
 * call itself (`closedByUpstream`: Claude `content_block_stop`, Responses
 * `function_call_arguments.done` / `output_item.done`), because a tool without arguments can
 * stream nothing before its close event.
 */
export function isCompleteToolCallArguments(args: unknown, closedByUpstream = false): boolean {
  const text = typeof args === "string" ? args.trim() : "";
  if (text.length === 0) return closedByUpstream;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/**
 * Tool calls a cut stream may still present. When the stream reached its terminal signal
 * (`streamCut` false), or every call is complete, the calls pass through unchanged. Otherwise
 * ALL of them are withheld, not only the broken one: a message that still carries `tool_calls`
 * is re-labelled `finish_reason: "tool_calls"` by the parser and by both client normalizations,
 * which would hide the cut and let the client run a partial plan of a turn the model never
 * finished. With no calls left the turn reads as cut short.
 */
export function withholdCutToolCalls<T>(
  streamCut: boolean,
  toolCalls: T[],
  isComplete: (toolCall: T) => boolean
): T[] {
  if (!streamCut || toolCalls.every(isComplete)) return toolCalls;
  return [];
}
