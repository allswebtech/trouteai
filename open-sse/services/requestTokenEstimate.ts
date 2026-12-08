/**
 * One input-token estimate for a request, used everywhere TRouteAI decides whether a request
 * fits a model (combo gate, auto strategy, the per-target check in chatCore), so they never
 * disagree.
 *
 * It counts what the provider counts: the conversation, the system prompt / instructions,
 * tools and the response format. Reasoning is left out, of earlier turns and of the turn in
 * progress (a tool loop), with its signatures: Anthropic drops previous assistant thinking
 * from the context window, and Kiro's own count of real Claude Code sessions grows by about
 * 0.07 tokens per character of the current turn's thinking and 0.12 per character of earlier
 * thinking, against 0.44 per character of text. Counted, it made long sessions look several
 * times bigger than they were (one helper with 806,000 thinking characters: the estimate 1.51
 * times Kiro's count, so the gate refused a request Kiro took). Without it, over 302 requests
 * of 22 real sessions the estimate was at most 0.52 of Kiro's count, so a request is refused
 * only when it is about twice the window.
 *
 * The count is characters / 4 of the JSON (contextManager.estimateTokens, which also gives
 * images a bounded size), so callers compare it with a tolerance
 * (utils/contextOverflowError.ts).
 */

import { estimateTokens } from "./contextManager.ts";

type JsonRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonRecord =>
  !!value && typeof value === "object" && !Array.isArray(value);

const THINKING_BLOCK_TYPES = new Set(["thinking", "redacted_thinking", "reasoning"]);

// An empty array/object (e.g. a default `messages: []` some entrypoints inject) has no real
// content; counting its brackets would charge phantom tokens.
export function hasEstimableContent(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

function withoutReasoning(message: JsonRecord): JsonRecord | null {
  // Responses API: reasoning items sit directly in `input[]`.
  if (THINKING_BLOCK_TYPES.has(String(message.type))) return null;
  let next = message;
  if ("reasoning_content" in next || "reasoning" in next) {
    const { reasoning_content: _rc, reasoning: _r, ...rest } = next;
    next = rest;
  }
  for (const key of ["content", "parts"] as const) {
    const parts = next[key];
    if (!Array.isArray(parts)) continue;
    const kept = parts.filter(
      (part) =>
        !(isRecord(part) && (THINKING_BLOCK_TYPES.has(String(part.type)) || part.thought === true))
    );
    if (kept.length !== parts.length) next = { ...next, [key]: kept };
  }
  return next;
}

/** The conversation without reasoning (earlier turns and the turn in progress). */
function withoutReasoningBlocks(messages: unknown): unknown {
  if (!Array.isArray(messages)) return messages;
  return messages
    .map((message) => (isRecord(message) ? withoutReasoning(message) : message))
    .filter((message) => message !== null);
}

/** Estimated input tokens of a chat request in any supported format. */
export function estimateRequestInputTokens(body: unknown): number {
  if (!isRecord(body)) return 0;
  const request = isRecord(body.request) ? body.request : null; // Antigravity envelope
  const conversation = [body.messages, body.input, body.contents, request?.contents].find(
    hasEstimableContent
  );
  const payload: JsonRecord = {};
  if (conversation !== undefined) payload.conversation = withoutReasoningBlocks(conversation);
  for (const [key, value] of Object.entries({
    system: body.system,
    instructions: body.instructions,
    systemInstruction: body.systemInstruction ?? request?.systemInstruction,
    tools: body.tools ?? request?.tools,
    functions: body.functions,
    response_format: body.response_format,
  })) {
    if (hasEstimableContent(value)) payload[key] = value;
  }
  return Object.keys(payload).length > 0 ? estimateTokens(payload) : 0;
}
