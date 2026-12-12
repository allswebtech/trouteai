const OPENAI_FINISH_REASONS = new Set([
  "stop",
  "length",
  "tool_calls",
  "content_filter",
  "function_call",
]);

export function isIncompleteFinishReason(reason: unknown): boolean {
  return reason === "length" || reason === "content_filter";
}

const SAFETY_FINISH_REASONS = new Set([
  "safety",
  "recitation",
  "blocklist",
  "prohibited_content",
  "content_filtered",
  "policy_violation",
  "malformed_response",
  "spii",
  "image_safety",
]);

// Gemini/Antigravity finish reasons that mean the model ABORTED the turn before
// completing it — most commonly a tool call the model started narrating but
// Gemini could not parse/execute (MALFORMED_FUNCTION_CALL, UNEXPECTED_TOOL_CALL).
// Distinct from SAFETY_FINISH_REASONS: those are deliberate, deterministic
// content blocks; these are execution failures mid tool-call. Left un-mapped
// here (still passed through raw, e.g. "malformed_function_call") so an
// OpenAI-format client at least sees a non-standard-but-honest value instead of
// a misleading "stop" — downstream Claude translation classifies them via
// isAbortFinishReason() so it does not collapse them to a clean "end_turn"
// (an aborted tool call must not present to the client
// as a successful completion).
const ABORT_FINISH_REASONS = new Set([
  "malformed_function_call",
  "unexpected_tool_call",
  "finish_reason_unspecified",
  "other",
  "language",
  "no_image",
]);

export function isAbortFinishReason(value: unknown): boolean {
  if (typeof value !== "string") return false;
  return ABORT_FINISH_REASONS.has(value.toLowerCase());
}

// Valid Anthropic Messages API `stop_reason` values.
const CLAUDE_STOP_REASONS = new Set([
  "end_turn",
  "max_tokens",
  "stop_sequence",
  "tool_use",
  "pause_turn",
  "refusal",
]);

const OPENAI_TO_CLAUDE_STOP_REASONS: Record<string, string> = {
  stop: "end_turn",
  length: "max_tokens",
  tool_calls: "tool_use",
  // A safety block (Gemini SAFETY/RECITATION/BLOCKLIST/PROHIBITED_CONTENT are
  // normalized to content_filter upstream) is a refusal, not a completed turn.
  content_filter: "refusal",
};

// Single source of truth for OpenAI finish_reason → Claude stop_reason, shared
// by the streaming (openai-to-claude.ts) and non-streaming (responseTranslator.ts)
// translators so the two paths cannot drift apart again.
export function openAIFinishReasonToClaudeStopReason(reason: unknown): string {
  if (typeof reason !== "string" || !reason) return "end_turn";
  const mapped = OPENAI_TO_CLAUDE_STOP_REASONS[reason];
  if (mapped) return mapped;
  if (CLAUDE_STOP_REASONS.has(reason)) return reason;
  // Gemini/Antigravity abort reasons (MALFORMED_FUNCTION_CALL, …) must not
  // present as a clean completion (sub-bug #2): surface them as
  // "tool_use". Genuinely unknown reasons still fall back to "end_turn".
  return isAbortFinishReason(reason) ? "tool_use" : "end_turn";
}

// Subset of ABORT_FINISH_REASONS that specifically means "the model attempted a
// tool call and Gemini's parser rejected it" (as opposed to language/no_image/
// other, which aren't about tool calls at all). Live incident (dashboard log id
// 1784489701456-d8c0e9): passing "malformed_function_call" through raw as
// finish_reason left a real OpenAI-format client (OpenClaw) with a value it has
// no handling for at all — no tool_calls array, no recognized terminal state — so
// it silently never noticed the turn failed. gemini-to-openai.ts uses this to
// synthesize a tool_calls entry and finish_reason: "tool_calls" instead, routing
// the failure into the ordinary "tool call arguments didn't parse" path every
// OpenAI-compatible agent loop already has to handle.
const MALFORMED_TOOL_CALL_FINISH_REASONS = new Set([
  "malformed_function_call",
  "unexpected_tool_call",
]);

export function isMalformedToolCallFinishReason(value: unknown): boolean {
  if (typeof value !== "string") return false;
  return MALFORMED_TOOL_CALL_FINISH_REASONS.has(value.toLowerCase());
}

// Claude stop_reason values with an exact OpenAI equivalent: the same end state under another
// name. Sent raw on an OpenAI-format answer they read as a provider fault to a strict OpenAI
// client, which then throws away a complete answer. Abort reasons (isAbortFinishReason) stay
// raw on purpose: turning those into a clean "stop" would hide a failed turn.
const CLAUDE_TO_OPENAI_FINISH_REASONS = new Map([
  ["end_turn", "stop"],
  ["stop_sequence", "stop"],
  ["pause_turn", "stop"],
  ["refusal", "content_filter"],
  ["tool_use", "tool_calls"],
  ["model_context_window_exceeded", "length"],
]);

export function normalizeOpenAICompatibleFinishReason(value: unknown): unknown {
  if (typeof value !== "string") return value;
  if (!value.trim()) return null;

  const normalized = value.toLowerCase();
  if (OPENAI_FINISH_REASONS.has(normalized)) return normalized;
  if (normalized === "max_tokens") return "length";
  if (SAFETY_FINISH_REASONS.has(normalized)) return "content_filter";
  // Cross-vendor synonyms for a state OpenAI already has a name for. Checked
  // before the raw fallthrough so an Anthropic-format stop reason can never land
  // on an OpenAI-shaped stream as an unrecognized value.
  const claudeEquivalent = CLAUDE_TO_OPENAI_FINISH_REASONS.get(normalized);
  if (claudeEquivalent) return claudeEquivalent;

  return normalized;
}

export function normalizeOpenAICompatibleFinishReasonString(
  value: unknown,
  fallback = "stop"
): string {
  const normalized = normalizeOpenAICompatibleFinishReason(value);
  return typeof normalized === "string" && normalized ? normalized : fallback;
}

/** Message ids of the Messages API start with `msg_`; other upstream ids are prefixed. */
export function toClaudeMessageId(id: unknown): string {
  const raw = typeof id === "string" || typeof id === "number" ? String(id) : "";
  if (raw.startsWith("msg_")) return raw;
  const tail = raw.replace(/^chatcmpl-/, "").replace(/[^A-Za-z0-9_-]/g, "");
  return `msg_${tail || Date.now()}`;
}

// Map an OpenAI finish_reason to a Claude stop_reason. Shared by the streaming
// and non-streaming OpenAI -> Claude paths.
export function convertFinishReason(reason: unknown): string {
  switch (reason) {
    case "stop":
      return "end_turn";
    case "length":
      return "max_tokens";
    case "tool_calls":
      return "tool_use";
    case "content_filter":
      return "refusal";
    // Already Anthropic's own value (a provider that says its context window is full).
    case "model_context_window_exceeded":
      return "model_context_window_exceeded";
    default:
      // Gemini/Antigravity abort reasons (e.g. MALFORMED_FUNCTION_CALL) are not
      // a clean stop, so surface them as "tool_use". Unknown values stay "end_turn".
      return isAbortFinishReason(reason) ? "tool_use" : "end_turn";
  }
}
