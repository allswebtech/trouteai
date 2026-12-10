/**
 * A complete JSON response document served under `text/event-stream`.
 *
 * A forced-streaming upstream answering a non-streaming client can return one whole JSON
 * document (an OpenAI `chat.completion`, a Responses `response` or a Claude `message`) under an
 * event-stream content type, sometimes with a `data: [DONE]` sentinel glued after the closing
 * brace. None of its lines is a real `data:` frame, so the buffered-SSE parsers find nothing and
 * the request used to fail as `invalid_sse`. This reads such a body as the non-stream response it
 * actually is.
 *
 * A structured error envelope (`{"error":{...}}`) is not an answer: it comes back as kind "error"
 * with its sanitized message, so the caller still fails the attempt (a combo falls back, the
 * failure is recorded) but shows the real upstream message instead of the generic one. Anything
 * else (truncated JSON, trailing garbage, unknown objects, bare stream chunks) returns null so the
 * caller keeps its invalid-SSE failure.
 */

import { FORMATS } from "../../translator/formats.ts";
import { sanitizeErrorMessage } from "../../utils/error.ts";

type JsonRecord = Record<string, unknown>;

const TRAILING_DONE_SENTINEL = /data:[ \t]*\[DONE\]\s*$/;

function isRecord(value: unknown): value is JsonRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function detectResponseDocumentFormat(doc: JsonRecord): string | null {
  if (Array.isArray(doc.choices) && doc.choices.some((c) => isRecord(c) && isRecord(c.message))) {
    return FORMATS.OPENAI;
  }
  if (doc.object === "response" && Array.isArray(doc.output)) return FORMATS.OPENAI_RESPONSES;
  if (doc.type === "message" && Array.isArray(doc.content)) return FORMATS.CLAUDE;
  return null;
}

function structuredErrorMessage(doc: JsonRecord): string | null {
  const err = doc.error;
  let message = "";
  if (typeof err === "string") {
    message = err;
  } else if (isRecord(err) && Object.keys(err).length > 0) {
    message = typeof err.message === "string" && err.message ? err.message : JSON.stringify(err);
  }
  if (!message) return null;
  return sanitizeErrorMessage(message) || null;
}

// Mirrors parseNonStreamingSSEPayload: the preferred (target) format keeps its own label when
// its parser family matches the document; otherwise the document's own format is used.
function parserFamily(format: string): string {
  if (format === FORMATS.OPENAI_RESPONSES || format === FORMATS.CLAUDE) return format;
  if (format === FORMATS.GEMINI || format === FORMATS.ANTIGRAVITY) return FORMATS.GEMINI;
  return FORMATS.OPENAI;
}

export type JsonDocumentBehindEventStream =
  { kind: "document"; body: JsonRecord; format: string } | { kind: "error"; message: string };

/**
 * Parse one complete JSON document that arrived behind an event-stream content type.
 * Returns a recognised response document with the format label the caller should treat it as,
 * an upstream error envelope's sanitized message, or null when the body is neither.
 */
export function parseJsonDocumentBehindEventStream(
  rawBody: string,
  targetFormat: string
): JsonDocumentBehindEventStream | null {
  const text = String(rawBody || "")
    .trim()
    .replace(TRAILING_DONE_SENTINEL, "")
    .trim();
  if (!text.startsWith("{") || !text.endsWith("}")) return null;

  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(doc)) return null;

  const detected = detectResponseDocumentFormat(doc);
  if (detected) {
    return {
      kind: "document",
      body: doc,
      format: parserFamily(targetFormat) === detected ? targetFormat : detected,
    };
  }
  const message = structuredErrorMessage(doc);
  return message ? { kind: "error", message } : null;
}
