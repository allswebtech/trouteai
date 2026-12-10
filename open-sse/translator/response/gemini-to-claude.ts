import { register } from "../registry.ts";
import { FORMATS } from "../formats.ts";
import { caseInsensitiveToolNameLookup } from "../helpers/toolCallHelper.ts";
import { stripGeminiPlaceholderArgs } from "../helpers/geminiPlaceholderArgs.ts";
import {
  isAbortFinishReason,
  normalizeOpenAICompatibleFinishReason,
} from "../../utils/finishReason.ts";
import { declaredToolNames, restoreClaudeToolName } from "../helpers/claudeToolName.ts";

/**
 * Direct Gemini → Claude response translator.
 * Converts Gemini streaming chunks directly to Claude Messages API
 * streaming events, skipping the OpenAI hub intermediate step.
 *
 * Fix: Keep the text content_block open across streaming chunks
 * instead of opening+closing it on every chunk. This prevents Claude Code
 * from rendering each delta on a separate line.
 */
export function geminiToClaudeResponse(chunk, state) {
  if (!chunk) return null;

  // Handle Antigravity wrapper
  const response = chunk.response || chunk;
  if (!response || !response.candidates?.[0]) return null;

  const results = [];
  const candidate = response.candidates[0];
  const content = candidate.content;

  // ── Initialize: emit message_start ─────────────────────────────
  if (!state.messageId) {
    state.messageId = response.responseId || `msg_${Date.now()}`;
    state.model = response.modelVersion || "gemini";
    state.contentBlockIndex = 0;
    // Track open text block so we can keep it open across chunks
    state.openTextBlockIdx = null;

    results.push({
      type: "message_start",
      message: {
        id: state.messageId,
        type: "message",
        role: "assistant",
        model: state.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
  }

  // ── Process parts ──────────────────────────────────────────────
  if (content?.parts) {
    for (const part of content.parts) {
      const hasThoughtSig = part.thoughtSignature || part.thought_signature;
      const isThought = part.thought === true;

      // Thinking content → thinking block (always open+close per chunk)
      if (isThought && part.text) {
        // Close any open text block first
        if (state.openTextBlockIdx !== null) {
          results.push({ type: "content_block_stop", index: state.openTextBlockIdx });
          state.openTextBlockIdx = null;
        }
        const idx = state.contentBlockIndex++;
        results.push({
          type: "content_block_start",
          index: idx,
          content_block: { type: "thinking", thinking: "", signature: "" },
        });
        results.push({
          type: "content_block_delta",
          index: idx,
          delta: { type: "thinking_delta", thinking: part.text },
        });
        results.push({ type: "content_block_stop", index: idx });
        continue;
      }

      // Function call → tool_use block
      if (part.functionCall) {
        // Close any open text block first
        if (state.openTextBlockIdx !== null) {
          results.push({ type: "content_block_stop", index: state.openTextBlockIdx });
          state.openTextBlockIdx = null;
        }
        const fc = part.functionCall;
        const rawToolName = fc.name;
        // The spelling the request declared ("Read" for Claude Code, "read" for OpenCode), not
        // a fixed lowercase form: Claude Code refuses a name it did not declare.
        const restoredToolName = restoreClaudeToolName(
          caseInsensitiveToolNameLookup(rawToolName, state.toolNameMap) || rawToolName,
          declaredToolNames(state.toolSchemas),
          state.toolNameMap
        );
        const idx = state.contentBlockIndex++;
        const toolId = fc.id || `toolu_${Date.now()}_${idx}`;

        results.push({
          type: "content_block_start",
          index: idx,
          content_block: {
            type: "tool_use",
            id: toolId,
            name: restoredToolName,
            input: {},
          },
        });

        const argsStr = JSON.stringify(
          stripGeminiPlaceholderArgs(
            restoredToolName,
            fc.args || {},
            state.toolSchemas,
            rawToolName
          )
        );
        results.push({
          type: "content_block_delta",
          index: idx,
          delta: { type: "input_json_delta", partial_json: argsStr },
        });
        results.push({ type: "content_block_stop", index: idx });

        if (!state.hasToolUse) state.hasToolUse = true;
        continue;
      }

      // Regular text content → keep text block open across streaming chunks
      const isRegularText = part.text !== undefined && part.text !== "" && !hasThoughtSig;
      const isTextAfterThinking =
        hasThoughtSig &&
        part.text !== undefined &&
        part.text !== "" &&
        !isThought &&
        !part.functionCall;

      if (isRegularText || isTextAfterThinking) {
        // Open a new text block only if none is open yet
        if (state.openTextBlockIdx === null) {
          const idx = state.contentBlockIndex++;
          state.openTextBlockIdx = idx;
          results.push({
            type: "content_block_start",
            index: idx,
            content_block: { type: "text", text: "" },
          });
        }
        // Always emit delta into the SAME open block (no open+close per chunk)
        results.push({
          type: "content_block_delta",
          index: state.openTextBlockIdx,
          delta: { type: "text_delta", text: part.text },
        });
      }
    }
  }

  // ── Usage metadata ─────────────────────────────────────────────
  const usageMeta = response.usageMetadata || chunk.usageMetadata;
  if (usageMeta && typeof usageMeta === "object") {
    const inputTokens =
      typeof usageMeta.promptTokenCount === "number" ? usageMeta.promptTokenCount : 0;
    const candidatesTokens =
      typeof usageMeta.candidatesTokenCount === "number" ? usageMeta.candidatesTokenCount : 0;
    const thoughtsTokens =
      typeof usageMeta.thoughtsTokenCount === "number" ? usageMeta.thoughtsTokenCount : 0;
    // Gemini names the cached part only when some of the prompt was cached: when the field is
    // left out nothing is known, so the Claude-form usage says null rather than 0.
    const cachedTokens =
      typeof usageMeta.cachedContentTokenCount === "number"
        ? usageMeta.cachedContentTokenCount
        : null;

    // promptTokenCount holds the cached part; the Messages API's input_tokens leaves the cache
    // reads out (as the non-streamed translation does), so they are not counted twice.
    state.usage = {
      input_tokens: Math.max(0, inputTokens - (cachedTokens ?? 0)),
      output_tokens: candidatesTokens + thoughtsTokens,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: cachedTokens,
    };
  }

  // ── Finish reason → close open blocks + message_delta + message_stop ──
  if (candidate.finishReason) {
    // Close any still-open text block before finishing
    if (state.openTextBlockIdx !== null) {
      results.push({ type: "content_block_stop", index: state.openTextBlockIdx });
      state.openTextBlockIdx = null;
    }

    let stopReason;
    const reason = candidate.finishReason.toLowerCase();
    if (normalizeOpenAICompatibleFinishReason(reason) === "content_filter") {
      // Content blocked by Gemini (safety, recitation, a blocklist, prohibited content). Text
      // streamed before it has already reached the client; "refusal" is Claude's own name for
      // a blocked turn, where end_turn would read as a complete answer. It wins over a tool
      // call sent before the block: the client must not run a call from a blocked turn.
      stopReason = "refusal";
    } else if (state.hasToolUse || reason === "tool_calls") {
      stopReason = "tool_use";
    } else if (reason === "max_tokens" || reason === "length") {
      stopReason = "max_tokens";
    } else if (isAbortFinishReason(reason)) {
      // Aborted/malformed tool call (e.g. MALFORMED_FUNCTION_CALL,
      // UNEXPECTED_TOOL_CALL). Surface as tool_use rather than a clean end_turn
      // so the client sees the turn did not complete normally. Same fix as the
      // hub path (openai-to-claude.ts) — this direct Gemini→Claude translator is
      // the one Claude Code hits through an antigravity/Gemini-routed model.
      stopReason = "tool_use";
    } else {
      stopReason = "end_turn";
    }

    results.push({
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: state.usage || { input_tokens: 0, output_tokens: 0 },
    });

    results.push({ type: "message_stop" });
  }

  return results.length > 0 ? results : null;
}

// Register as direct path: Gemini → Claude
register(FORMATS.GEMINI, FORMATS.CLAUDE, null, geminiToClaudeResponse);
register(FORMATS.ANTIGRAVITY, FORMATS.CLAUDE, null, geminiToClaudeResponse);
