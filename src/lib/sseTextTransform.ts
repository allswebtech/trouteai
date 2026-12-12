import { transformStreamWithCancel } from "../../open-sse/utils/cancelableTransformStream.ts";
import { resolveStreamIndices } from "./streamIndices";
import { createResponsesSseText } from "./responsesSseText";

export type FieldCategory = "content" | "reasoning" | "toolArgs" | "partialJson";

// Keys that always map to one category, wherever they appear in the chunk.
const FIXED_CATEGORY_MAP: Record<string, FieldCategory> = {
  reasoning: "reasoning",
  thinking: "reasoning",
  reasoning_content: "reasoning",
  arguments: "toolArgs",
  partial_json: "partialJson",
};

// Protocol and system metadata: never processed or buffered as text, in any JSON shape. The
// live pass below and the flush of streamingPiiTransform.ts both use this one list; any other
// string counts as answer text and would be spliced into the next text delta.
export const METADATA_KEYS = new Set([
  "id",
  "model",
  "object",
  "created",
  "finish_reason",
  "finishReason",
  "native_finish_reason",
  "role",
  "type",
  "index",
  "stop_reason",
  "stop_sequence",
  "system_fingerprint",
  "service_tier",
  "usage",
  "prompt_tokens",
  "completion_tokens",
  "total_tokens",
  "input_tokens",
  "output_tokens",
  "logprobs",
  "refusal",
  "name",
  "event",
  // Responses API ids and opaque values.
  "call_id",
  "item_id",
  "obfuscation",
  "encrypted_content",
  "response_id",
  "previous_response_id",
  "status",
]);

const atEnvelope = (_parentKey: string, location: EnvelopeLocation) =>
  location === "root" || ENVELOPE_USAGE_CONTAINERS.has(location);

// Names that are protocol values only where a provider puts them. Anywhere else (tool input, a
// Gemini functionCall.args object, user data) the same name is text and is processed.
const SCOPED_METADATA_KEYS: Record<
  string,
  (parentKey: string, location: EnvelopeLocation) => boolean
> = {
  // Mistral pads every streamed chunk with a random run of letters and digits in "p".
  p: (_parentKey, location) => location === "root",
  // OpenRouter routing details, and its reasoning records' format.
  provider: (_parentKey, location) => location === "root",
  format: (parentKey) => parentKey === "reasoning_details",
  // Request ids of OpenAI-like servers and Anthropic usage details.
  request_id: atEnvelope,
  speed: atEnvelope,
  inference_geo: atEnvelope,
  // Thinking signatures: Claude blocks and deltas, reasoning records, and the signature a Chat
  // delta carries for its reasoning.
  signature: (parentKey) =>
    parentKey === "delta" ||
    parentKey === "content_block" ||
    parentKey === "content" ||
    parentKey === "reasoning_details",
  reasoning_signature: (parentKey) => parentKey === "delta",
};

/**
 * Where a value sits, seen from the root of the SSE JSON event:
 * - `"root"`: the event object itself (or an element of a root JSON array);
 * - `"message"` | `"response"` | `"x_groq"`: the top-level envelopes that own a metering
 *   `usage` object (Claude `message_start.message`, Responses `response.*.response`, Groq);
 * - `"payload"`: anywhere deeper (choices, tool input, function arguments, user data).
 */
export type EnvelopeLocation = "root" | "message" | "response" | "x_groq" | "payload";

const ENVELOPE_USAGE_CONTAINERS = new Set<EnvelopeLocation>(["message", "response", "x_groq"]);

/** The location after stepping from `location` into property `key`. */
export function nextEnvelopeLocation(
  location: EnvelopeLocation,
  key: string,
  isArray = false
): EnvelopeLocation {
  if (isArray) return location;
  if (location === "root" && (key === "message" || key === "response" || key === "x_groq")) {
    return key;
  }
  return "payload";
}

/**
 * True for a subtree that is not walked: the envelope's own metering subtree (`usage`,
 * `usageMetadata`, `timings`, ...), and the token log probabilities of a choice or candidate
 * (`choices[].logprobs`, `candidates[].logprobsResult`), whose tokens describe the answer and
 * would otherwise be spliced into it. Only at those places: the same names inside tool input or
 * other payload are user data and are still processed. `parentKey` is the key of the object
 * that holds `key`, as in classifyField.
 */
export function isMetadataSubtree(
  key: string,
  location: EnvelopeLocation = "payload",
  parentKey = ""
): boolean {
  if (key === "logprobs" && parentKey === "choices") return true;
  if (key === "logprobsResult" && parentKey === "candidates") return true;
  if (location === "root") {
    return (
      key === "usage" ||
      key === "usageMetadata" ||
      key === "timings" ||
      key === "usage_evidence" ||
      key === "usageEvidence"
    );
  }
  if (ENVELOPE_USAGE_CONTAINERS.has(location)) {
    return key === "usage" || key === "usage_evidence" || key === "usageEvidence";
  }
  return false;
}

// Anthropic Messages SSE frames. Their streamed text sits at fixed places (block text, thinking,
// tool-input JSON) and only those go through the rolling buffers; the other strings of these
// frames are processed where they sit.
const CLAUDE_EVENT_TYPES = new Set([
  "message_start",
  "content_block_start",
  "content_block_delta",
  "content_block_stop",
  "message_delta",
  "message_stop",
  "ping",
]);

export function isClaudeStreamEvent(json: any): boolean {
  return !!json && typeof json.type === "string" && CLAUDE_EVENT_TYPES.has(json.type);
}

// A Claude stream that fails midway ends with `{"type":"error","error":{"type","message"}}`. It
// closes the answer: the held-back tails go out before it, and its message is masked as a value
// of its own, never through an answer buffer (it would come back later as the answer's tail).
// A Responses `error` event keeps its fields at the root and is not this frame.
export function isClaudeErrorEvent(json: any): boolean {
  return (
    !!json &&
    json.type === "error" &&
    !!json.error &&
    typeof json.error === "object" &&
    !Array.isArray(json.error)
  );
}

// An OpenAI-format stream that fails midway ends with a frame whose root `error` object says why:
// the gateway's in-band error (`choices[].finish_reason: "error"` beside `error`) or a context
// overflow (`{"error":{"message","type","code"}}`, no choices). Like the Claude error frame it
// closes the answer: the held-back tails go out before it, its strings are masked as values of
// their own (never through an answer buffer), and its protocol values pass as they are.
export function isRootErrorFrame(json: any): boolean {
  return (
    !!json &&
    typeof json === "object" &&
    !Array.isArray(json) &&
    !!json.error &&
    typeof json.error === "object" &&
    !Array.isArray(json.error) &&
    !isClaudeErrorEvent(json) &&
    !(typeof json.type === "string" && json.type.startsWith("response."))
  );
}

// What an agent acts on (OpenAI `code` such as context_length_exceeded, `type`, `param`): never
// masked.
const ERROR_PROTOCOL_KEYS = new Set(["code", "type", "param"]);

function redactErrorObject(obj: any, redact: (text: string) => string, parentKey = "error"): void {
  if (!obj || typeof obj !== "object") return;
  const isArray = Array.isArray(obj);
  for (const key of Object.keys(obj)) {
    const value = obj[key];
    if (typeof value === "string") {
      if (ERROR_PROTOCOL_KEYS.has(key) || classifyField(key, parentKey) === null) continue;
      obj[key] = redact(value);
    } else if (value && typeof value === "object") {
      redactErrorObject(value, redact, isArray ? parentKey : key);
    }
  }
}

type ClaudeStreamedPath = { holder: any; field: string; category: FieldCategory };

// The fields of a Claude frame that stream through the rolling buffers.
function claudeStreamedPaths(json: any): ClaudeStreamedPath[] {
  if (json.type === "content_block_start") {
    const holder = json.content_block;
    return [
      { holder, field: "text", category: "content" },
      { holder, field: "thinking", category: "reasoning" },
    ];
  }
  if (json.type !== "content_block_delta") return [];
  const holder = json.delta;
  if (holder?.type === "text_delta") return [{ holder, field: "text", category: "content" }];
  if (holder?.type === "thinking_delta") {
    return [{ holder, field: "thinking", category: "reasoning" }];
  }
  if (holder?.type === "input_json_delta") {
    return [{ holder, field: "partial_json", category: "partialJson" }];
  }
  return [];
}

// Protocol values of Claude frames that METADATA_KEYS does not cover: a redaction hit would
// break them (`tool_use_id` links a result to its call, `encrypted_index` and a
// `redacted_thinking` block are opaque values the client sends back as they are).
const CLAUDE_OPAQUE_KEYS = new Set(["tool_use_id", "encrypted_index"]);

// Process every other string of a Claude frame in place (search results, citations, tool
// input), without the buffers. A metadata key skips a string value only; an object or array
// under it is still walked, because tool input can use those names for its own data.
function redactClaudeFrameStrings(
  obj: any,
  streamed: ClaudeStreamedPath[],
  redact: (text: string) => string,
  parentKey = "",
  location: EnvelopeLocation = "root"
): void {
  if (!obj || typeof obj !== "object" || obj.type === "redacted_thinking") return;
  const isArray = Array.isArray(obj);
  for (const key of Object.keys(obj)) {
    if (CLAUDE_OPAQUE_KEYS.has(key)) continue;
    if (streamed.some((path) => path.holder === obj && path.field === key)) continue;
    if (typeof obj[key] !== "string") {
      if (isMetadataSubtree(key, location)) continue;
      redactClaudeFrameStrings(
        obj[key],
        streamed,
        redact,
        isArray ? parentKey : key,
        nextEnvelopeLocation(location, key, isArray)
      );
    } else if (classifyField(key, parentKey, location) !== null) {
      obj[key] = redact(obj[key]);
    }
  }
}

// Responses API events whose `delta` carries tool-call arguments (JSON), not answer text.
export function isResponsesToolArgsDelta(json: any): boolean {
  const t = json?.type;
  return (
    typeof t === "string" &&
    t.startsWith("response.") &&
    (t.includes("_arguments.") || t.startsWith("response.custom_tool_call_input."))
  );
}

/**
 * The category of a string field, or `null` for metadata that passes as it is. `parentKey` is
 * the key of the object that holds `key` (empty at the root): `text` is answer text everywhere
 * except in a `reasoning_details[]` record, where it is reasoning, and that record's `data` is
 * an encrypted payload. Any string not known as metadata counts as content, so text of a shape
 * this code does not know is still processed rather than lost.
 */
export function classifyField(
  key: string,
  parentKey = "",
  location: EnvelopeLocation = "payload"
): FieldCategory | null {
  if (FIXED_CATEGORY_MAP[key]) {
    return FIXED_CATEGORY_MAP[key];
  }
  if (key === "text" && parentKey === "reasoning_details") {
    return "reasoning";
  }
  if (key === "data" && parentKey === "reasoning_details") {
    return null;
  }
  if (
    key === "usage_provenance" &&
    (location === "root" || ENVELOPE_USAGE_CONTAINERS.has(location))
  ) {
    return null;
  }
  const scoped = SCOPED_METADATA_KEYS[key];
  if (scoped && Object.hasOwn(SCOPED_METADATA_KEYS, key)) {
    return scoped(parentKey, location) ? null : "content";
  }
  if (METADATA_KEYS.has(key)) {
    return null;
  }
  return "content";
}

/** An encrypted reasoning record is protocol state, unknown extension fields included. */
export function isOpaqueReasoningDetail(value: unknown, parentKey: string): boolean {
  return (
    parentKey === "reasoning_details" &&
    value !== null &&
    typeof value === "object" &&
    (value as Record<string, unknown>).type === "reasoning.encrypted"
  );
}

/**
 * A made-up flush chunk must not send again the encrypted records the original chunks already
 * carried. Call it on the cloned flush template only, never on an incoming chunk.
 */
export function omitEmittedOpaqueReasoningFromFlush(value: unknown): void {
  if (!value || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  for (const [key, child] of Object.entries(record)) {
    if (key === "reasoning_details" && Array.isArray(child)) {
      const remaining = child.filter((detail) => !isOpaqueReasoningDetail(detail, key));
      if (remaining.length) record[key] = remaining;
      else delete record[key];
    } else {
      omitEmittedOpaqueReasoningFromFlush(child);
    }
  }
}

// For callers that want a category for every key; internal code uses classifyField to skip
// metadata.
export function getFieldCategory(key: string): FieldCategory {
  return classifyField(key) ?? "content";
}

const STOP_EVENT_TYPES = new Set([
  "response.done",
  "response.completed",
  "response.cancelled",
  "response.failed",
]);

export function checkIfStopSignal(json: any): boolean {
  if (!json || typeof json !== "object") return false;
  if (json.choices && Array.isArray(json.choices) && json.choices.some((c: any) => c.finish_reason))
    return true;
  if (
    json.candidates &&
    Array.isArray(json.candidates) &&
    json.candidates.some((c: any) => c.finishReason)
  )
    return true;
  if (json.type === "content_block_stop") return true;
  if (json.type === "message_stop") return true;
  if (json.type === "message_delta" && json.delta?.stop_reason) return true;
  if (STOP_EVENT_TYPES.has(json.type)) return true;
  return false;
}

export function checkIfSnapshot(json: any): boolean {
  if (!json || typeof json !== "object") return false;
  if (typeof json.type === "string") {
    const t = json.type;
    if (t.endsWith(".done") || t.endsWith(".completed") || STOP_EVENT_TYPES.has(t)) return true;
  }
  return false;
}

const fallbackDecoder = new TextDecoder();

/**
 * Parse SSE and hand the text fields of each provider frame to `processor`, keeping the event
 * framing. Snapshots are processed as values of their own; buffered tails are drained before
 * a stop event or at the end. Responses frames go through per item / part lanes, Claude frames
 * buffer per content block.
 */
export function createSseTextTransform(
  processor: (
    text: string,
    field: FieldCategory,
    isStopSignal?: boolean,
    index?: string | number,
    isSnapshot?: boolean,
    fieldName?: string
  ) => string,
  onFlush?: (lastJson: any, isJsonStream?: boolean, lastContentJson?: any) => any,
  onCancel?: () => void,
  opts?: { processToolArgs?: boolean; releaseResponsesLane?: (index: string) => void }
): TransformStream {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8");
  let lineBuffer = "";
  let lastPrefix = "data: ";
  let lastJson: any = null;
  let lastContentJson: any = null;
  let isJsonStream = false;
  let flushed = false;
  let errored = false;
  let currentEventLine = "";
  let lastEventLine = "";
  let pendingEventLine = "";
  const responses = createResponsesSseText(processor, {
    processToolArgs: opts?.processToolArgs,
    release: opts?.releaseResponsesLane,
    classify: classifyField,
    isMetadataSubtree,
    nextEnvelopeLocation,
  });
  let responsesStream = false;
  const emitResponses = (
    events: Record<string, unknown>[],
    controller: TransformStreamDefaultController
  ) => {
    for (const event of events) {
      controller.enqueue(
        encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      );
    }
  };
  let sawEventLine = false;

  // A Claude flush is a made-up content_block_delta frame: a client that dispatches on the SSE
  // event name (the Anthropic SDKs) must see that event line, not the one of the last frame.
  const claudeFlushEventLine = () => (sawEventLine ? "event: content_block_delta" : "");

  // Only a Claude flush returns a list (one frame per content block and delta type). Any other
  // format may return a JSON array as one payload: it is sent as it is.
  const emitFlushed = (
    flushedValue: unknown,
    controller: TransformStreamDefaultController,
    eventLine: string,
    isClaudeFlush: boolean
  ) => {
    const values = isClaudeFlush && Array.isArray(flushedValue) ? flushedValue : [flushedValue];
    for (const value of values) {
      if (!value) continue;
      const prefix = lastPrefix || "data: ";
      const payload = typeof value === "string" ? value : JSON.stringify(value);
      if (eventLine) {
        controller.enqueue(encoder.encode(eventLine + "\n"));
      }
      controller.enqueue(encoder.encode(prefix + payload + "\n\n"));
    }
  };

  const handleLine = (line: string, controller: TransformStreamDefaultController) => {
    const trimmed = line.trim();
    if (trimmed === "" || line.startsWith(":")) {
      // Pass comments and empty lines through unchanged
      if (trimmed === "") {
        currentEventLine = "";
      }
      if (pendingEventLine) {
        controller.enqueue(encoder.encode(pendingEventLine + "\n"));
        pendingEventLine = "";
      }
      controller.enqueue(encoder.encode(line + "\n"));
      return;
    }

    if (line.startsWith("data:")) {
      const prefix = line.startsWith("data: ") ? "data: " : "data:";
      lastPrefix = prefix;
      const segment = line.startsWith("data: ") ? line.slice(6) : line.slice(5);
      if (segment === "[DONE]") {
        if (responsesStream) emitResponses(responses.drain(), controller);
        if (!responsesStream && onFlush && !flushed) {
          const claude = isClaudeStreamEvent(lastJson);
          emitFlushed(
            onFlush(lastJson, isJsonStream, lastContentJson),
            controller,
            claude ? claudeFlushEventLine() : lastEventLine,
            claude
          );
          flushed = true;
        }
        if (pendingEventLine) {
          controller.enqueue(encoder.encode(pendingEventLine + "\n"));
          pendingEventLine = "";
        }
        controller.enqueue(encoder.encode(line + "\n"));
        return;
      }

      const trimmedSegment = segment.trim();
      if (trimmedSegment.startsWith("{") || trimmedSegment.startsWith("[")) {
        try {
          const json = JSON.parse(trimmedSegment);
          isJsonStream = true;

          let matched = false;

          const claudeError = !responsesStream && isClaudeErrorEvent(json);
          const rootError = !responsesStream && !claudeError && isRootErrorFrame(json);
          const isStopSignal = claudeError || rootError || checkIfStopSignal(json);
          const isSnapshot = checkIfSnapshot(json);

          // Walk the strings of the chunk and process each one, except metadata (classifyField
          // returns null for it). `parentKey` is the key of the enclosing object, the same
          // through array indexes, so a `reasoning_details[].text` is told apart from answer
          // text.
          const sanitizeObject = (
            obj: any,
            currentChoiceIdx = 0,
            currentToolIdx = 0,
            parentKey = "",
            location: EnvelopeLocation = "root"
          ) => {
            if (!obj || typeof obj !== "object") return;
            // An encrypted reasoning record passes byte for byte, all of its fields.
            if (isOpaqueReasoningDetail(obj, parentKey)) return;

            const { choiceIdx, toolIdx } = resolveStreamIndices(
              obj,
              currentChoiceIdx,
              currentToolIdx,
              parentKey
            );

            const compositeKey = `${choiceIdx}_${toolIdx}`;
            const isArray = Array.isArray(obj);

            for (const key of Object.keys(obj)) {
              // The error object of an error frame is masked on its own (below).
              if (rootError && obj === json && key === "error") continue;
              if (typeof obj[key] === "string") {
                const val = obj[key];
                // In Chat chunks and other text shapes `reasoning` and `reasoning_content` keep
                // their own buffers; Gemini and Responses keep their own routing.
                const fieldName =
                  Array.isArray(json.choices) ||
                  (key === "reasoning_content" &&
                    !Array.isArray(json.candidates) &&
                    !String(json.type ?? "").startsWith("response."))
                    ? key
                    : undefined;
                const field =
                  key === "delta" && obj === json && isResponsesToolArgsDelta(json)
                    ? "toolArgs"
                    : classifyField(key, parentKey, location);
                if (field === null) {
                  continue;
                }
                if (field === "toolArgs" || field === "partialJson") {
                  if (opts?.processToolArgs === true) {
                    obj[key] = processor(
                      val,
                      field,
                      isStopSignal,
                      compositeKey,
                      isSnapshot,
                      fieldName
                    );
                  }
                  matched = true;
                  continue;
                }
                obj[key] = processor(val, field, isStopSignal, compositeKey, isSnapshot, fieldName);
                matched = true;
              } else if (typeof obj[key] === "object") {
                if (isMetadataSubtree(key, location, parentKey)) continue;
                sanitizeObject(
                  obj[key],
                  choiceIdx,
                  toolIdx,
                  isArray ? parentKey : key,
                  nextEnvelopeLocation(location, key, isArray)
                );
              }
            }
          };

          // Anthropic frames: only block text, thinking and tool-input JSON stream through the
          // buffers, each block under its own index, so a thinking block never holds back the
          // text block after it. Every other string is processed in place as a value of its
          // own (no tail), so it does not count as content for the flush below.
          const sanitizeClaudeEvent = (): boolean => {
            const index = typeof json.index === "number" ? json.index : 0;
            const compositeKey = `${index}_0`;
            const streamed = claudeStreamedPaths(json);
            let touched = false;
            for (const { holder, field, category } of streamed) {
              if (!holder || typeof holder[field] !== "string") continue;
              touched = true;
              if (category === "partialJson" && opts?.processToolArgs !== true) continue;
              holder[field] = processor(
                holder[field],
                category,
                isStopSignal,
                compositeKey,
                isSnapshot
              );
            }
            redactClaudeFrameStrings(json, streamed, (text) =>
              processor(text, "content", false, compositeKey, true)
            );
            return touched;
          };

          const claudeEvent = claudeError || isClaudeStreamEvent(json);
          const isResponses = typeof json.type === "string" && json.type.startsWith("response.");
          if (isResponses) {
            responsesStream = true;
            // Tails drained by this frame go out before it (its event line is still pending).
            emitResponses(responses.transform(json), controller);
            matched = true;
          } else if (claudeEvent) {
            matched = sanitizeClaudeEvent();
          } else {
            if (rootError) {
              redactErrorObject(json.error, (text) =>
                processor(text, "content", false, "0_0", true)
              );
            }
            sanitizeObject(json, 0, 0);
          }

          if (!matched) {
            // Normal for control-only chunks (a closing frame, a usage-only frame).
            console.debug(
              "[SSE-TRANSFORM] No string fields sanitized in SSE JSON chunk. Keys:",
              Object.keys(json).slice(0, 5).join(", ")
            );
          } else {
            lastContentJson = json;
            // New content after an earlier flush (a thinking block closed before the text
            // block starts): the next stop signal must drain it again.
            flushed = false;
          }

          if (!isResponses && isStopSignal && onFlush && !flushed) {
            // A Claude stop signal passes its own frame (the flush drains every block that
            // still holds a tail, and the frame before may be a `ping`); other stop signals
            // keep the last frame as the template, as before.
            // An error frame that comes first is a template without its error: the tails go out
            // as answer text, and the error goes out once, in its own frame.
            const flushBase = claudeEvent
              ? json
              : lastJson || (rootError ? { ...json, error: undefined } : json);
            emitFlushed(
              onFlush(flushBase, isJsonStream, lastContentJson || lastJson || json),
              controller,
              claudeEvent ? claudeFlushEventLine() : lastEventLine,
              claudeEvent
            );
            // One block's stop drains that block only and does not latch: a block that never
            // sent its own content_block_stop is still drained by message_delta / message_stop.
            flushed = json.type !== "content_block_stop";
          }

          if (!isStopSignal && !isSnapshot) {
            lastEventLine = currentEventLine;
          }

          lastJson = json;
          if (pendingEventLine) {
            controller.enqueue(encoder.encode(pendingEventLine + "\n"));
            pendingEventLine = "";
          }
          controller.enqueue(encoder.encode(prefix + JSON.stringify(json) + "\n"));
        } catch (err: any) {
          if (err?.message?.startsWith("[PII]")) {
            throw err;
          }
          if (err instanceof SyntaxError) {
            // The segment starts like JSON (checked above) but did not parse: drop it.
            console.warn(
              "[SSE-TRANSFORM] Dropping malformed JSON chunk to prevent syntax injection:",
              trimmedSegment.slice(0, 100)
            );
            pendingEventLine = "";
          } else {
            throw err;
          }
        }
      } else {
        // Starts with data: but not JSON, process as raw text
        lastEventLine = currentEventLine;
        const processed = processor(segment, "content");
        if (pendingEventLine) {
          controller.enqueue(encoder.encode(pendingEventLine + "\n"));
          pendingEventLine = "";
        }
        controller.enqueue(encoder.encode(prefix + processed + "\n"));
      }
    } else {
      // Non-data line, pass through (e.g. event: content_block_delta)
      if (line.startsWith("event:")) {
        if (pendingEventLine) {
          controller.enqueue(encoder.encode(pendingEventLine + "\n"));
        }
        sawEventLine = true;
        currentEventLine = line;
        pendingEventLine = line;
      } else {
        if (pendingEventLine) {
          controller.enqueue(encoder.encode(pendingEventLine + "\n"));
          pendingEventLine = "";
        }
        controller.enqueue(encoder.encode(line + "\n"));
      }
    }
  };

  return transformStreamWithCancel<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      try {
        const chunkStr = decoder.decode(chunk, { stream: true });
        lineBuffer += chunkStr;
        const lines = lineBuffer.split(/\r?\n/);
        lineBuffer = lines.pop() || "";

        for (const line of lines) {
          handleLine(line, controller);
        }
      } catch (err: any) {
        // chunk is typed Uint8Array, so the [unavailable] fallback only fires if a
        // caller violates that contract at runtime. Keep the guard so a bad caller
        // logs a label instead of throwing inside the error path.
        const errorIsPii = !!err?.message?.startsWith("[PII]");
        let context = errorIsPii ? "[REDACTED_DUE_TO_PII]" : "[unavailable]";
        if (!errorIsPii && chunk instanceof Uint8Array) {
          context = fallbackDecoder.decode(chunk.slice(0, 200));
        }
        console.error("[SSE-TRANSFORM] Error in transform:", err, "chunk:", context);
        lineBuffer = "";
        errored = true;
        controller.error(err);
      }
    },
    flush(controller) {
      if (errored) return;
      try {
        const remaining = decoder.decode() + lineBuffer;
        if (remaining) {
          handleLine(remaining, controller);
        }
        if (pendingEventLine) {
          controller.enqueue(encoder.encode(pendingEventLine + "\n"));
          pendingEventLine = "";
        }
        if (responsesStream) emitResponses(responses.drain(), controller);
        if (!responsesStream && onFlush && !flushed) {
          const claude = isClaudeStreamEvent(lastJson);
          emitFlushed(
            onFlush(lastJson, isJsonStream, lastContentJson),
            controller,
            claude ? claudeFlushEventLine() : lastEventLine,
            claude
          );
        }
      } catch (err) {
        console.error("[SSE-TRANSFORM] Error in flush:", err);
        controller.error(err);
      }
    },
    cancel(reason: any) {
      if (onCancel) {
        onCancel();
      }
    },
  });
}
