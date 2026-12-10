/**
 * OpenAI to Kiro Request Translator
 * Converts OpenAI Chat Completions format to Kiro/AWS CodeWhisperer format. The Kiro rules
 * (turns, tools, effort, limits) live in openai-to-kiro/kiroTurns.ts and kiroPayload.ts and
 * are shared with the Claude translator (claude-to-kiro.ts); this file reads OpenAI's format.
 */
import { register } from "../registry.ts";
import { FORMATS } from "../formats.ts";
import {
  serializeToolResultContent,
  splitToolErrorMarker,
} from "./openai-to-kiro/messageHelpers.ts";
import { invalidRequestError } from "../helpers/claudeRequestParts.ts";
import {
  KiroTurnBuilder,
  isKiroEmptyPlaceholder,
  kiroSystemTurnSplit,
  wrapSystemReminder,
} from "./openai-to-kiro/kiroTurns.ts";
import {
  assembleKiroPayload,
  kiroEffortLevel,
  kiroJsonInstruction,
  type KiroToolChoice,
} from "./openai-to-kiro/kiroPayload.ts";

export {
  KIRO_UNSUPPORTED_CONTEXT_1M_MESSAGE,
  KIRO_UNSUPPORTED_CONTEXT_1M_SUFFIX,
  hasUnsupportedKiroContextSuffix,
} from "./openai-to-kiro/kiroPayload.ts";

function isTextOnlyAssistant(msg): boolean {
  return (
    msg?.role === "assistant" &&
    !(Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) &&
    !(Array.isArray(msg.content) && msg.content.some((c) => c?.type === "tool_use"))
  );
}

function carriesToolResults(msg): boolean {
  return Array.isArray(msg?.content) && msg.content.some((c) => c?.type === "tool_result");
}

/**
 * Is the text-only assistant message at `index` inside a batch of tool results, that is, does
 * another result of the same tool turn follow before real user text or a new tool-call turn?
 */
function hasFollowingToolResult(messages, index: number): boolean {
  for (let j = index + 1; j < messages.length; j++) {
    const next = messages[j];
    if (next?.role === "tool") return true;
    if (next?.role === "user") {
      if (!carriesToolResults(next)) return false;
      const hasText = next.content.some(
        (c) => (c?.type === "text" || c?.text) && String(c.text || "").trim()
      );
      return !hasText;
    }
    if (isTextOnlyAssistant(next)) continue;
    return false;
  }
  return false;
}

/**
 * The assistant text of a message. A text block that is only "(empty)" is a copy of the
 * gateway's own filler and is left out (kiroTurns.ts).
 */
function assistantText(msg): string {
  if (typeof msg.content === "string") {
    return isKiroEmptyPlaceholder(msg.content) ? "" : msg.content.trim();
  }
  if (!Array.isArray(msg.content)) return "";
  return msg.content
    .filter((c) => c?.type === "text" && !isKiroEmptyPlaceholder(c.text))
    .map((c) => c.text || "")
    .join("\n")
    .trim();
}

/**
 * Feed OpenAI messages to the Kiro turn builder.
 * Rules: system/tool/user -> user role, merge consecutive same roles
 */
function convertMessages(messages, builder: KiroTurnBuilder): number {
  const systemTurnSplit = kiroSystemTurnSplit(
    Array.isArray(messages) ? messages.map((m) => m?.role) : []
  );
  // The gateway's own answer after the system turn (not a copy from the client: it is kept).
  const systemAnswer = { role: "assistant", content: null };
  if (systemTurnSplit > 0) {
    messages = [
      ...messages.slice(0, systemTurnSplit),
      systemAnswer,
      ...messages.slice(systemTurnSplit),
    ];
  }

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    let role = msg.role;

    // Normalize: system/tool -> user
    if (role === "system" || role === "tool") {
      role = "user";
    }

    // A text-only assistant message between two results of the same tool turn would split the
    // results over two user turns, and Kiro answers 400 "Expected toolResult blocks" for the
    // tool uses the first one lacks. Hold the text back until the batch is complete.
    if (
      isTextOnlyAssistant(msg) &&
      builder.inToolResultTurn() &&
      hasFollowingToolResult(messages, i)
    ) {
      const text = assistantText(msg);
      if (text) builder.deferAssistantText(text);
      continue;
    }

    // After held-back text, the batch ends with the first message that is no tool result: close
    // it first, so new user text opens its own turn after the held-back assistant turn.
    if (
      builder.hasDeferredAssistantText() &&
      builder.currentRole === "user" &&
      msg.role !== "tool" &&
      !carriesToolResults(msg)
    ) {
      builder.closeTurn();
    }

    if (
      (role === "user" || role === "assistant") &&
      Array.isArray(msg.content) &&
      msg.content.some((c) => c == null)
    ) {
      throw invalidRequestError("Invalid request: a message's content holds a null entry.");
    }

    // If role changes, flush pending
    builder.setRole(role);

    if (msg === systemAnswer) {
      builder.addSystemTurnAnswer();
    } else if (role === "user") {
      // Extract content
      let content = "";
      if (typeof msg.content === "string") {
        content = msg.content;
      } else if (Array.isArray(msg.content)) {
        const textParts = msg.content
          .filter((c) => c.type === "text" || c.text)
          .map((c) => c.text || "");
        content = textParts.join("\n");

        // Images: carried to a model that sees, refused by name otherwise (see addImage).
        for (const block of msg.content) builder.addImage(block);

        // Check for tool_result blocks
        const toolResultBlocks = msg.content.filter((c) => c.type === "tool_result");
        if (toolResultBlocks.length > 0) {
          toolResultBlocks.forEach((block) => {
            const text = serializeToolResultContent(block.content);
            builder.addToolResult(block.tool_use_id, block.is_error ? "error" : "success", text);
          });
        }
      }

      // Handle tool role (from normalized)
      if (msg.role === "tool") {
        // Reuse the shared serializer so non-string content (arrays, structured/JSON
        // blocks, images) is never collapsed to an empty string. CodeWhisperer rejects a
        // toolResult whose content is [{ text: "" }] with 400 "Improperly formed request"
        // — the same failure mode that hit the Anthropic tool_result path.
        // Kiro's toolResult takes text only; images the tool returned were already added to the
        // turn's images above (a tool message is a user turn here).
        // A failed run arrives with the error marker as its first line (Claude's `is_error`
        // through the OpenAI format): Kiro has a status for it, the marker goes.
        const toolResult = splitToolErrorMarker(msg.content);
        const toolContent = serializeToolResultContent(toolResult.content);
        builder.addToolResult(
          msg.tool_call_id,
          toolResult.isError ? "error" : "success",
          toolContent
        );
      } else if (content) {
        // Kiro/CodeWhisperer has no `system` role, so system messages are
        // normalized to `user`. Wrap their content in <system-reminder> tags so
        // the model can tell the system prompt apart from real user input instead
        // of treating the full Claude Code prompt as something the user typed.
        builder.addUserText(msg.role === "system" ? wrapSystemReminder(content) : content);
      }
    } else if (role === "assistant") {
      // Extract text content and tool uses
      let textContent = "";
      let toolUses = [];

      textContent = assistantText(msg);
      if (Array.isArray(msg.content)) {
        toolUses = msg.content.filter((c) => c.type === "tool_use");
      }

      if (msg.tool_calls && msg.tool_calls.length > 0) {
        toolUses = msg.tool_calls;
      }

      // Signed thinking from an earlier Kiro answer (claude -> openai keeps it only for Kiro).
      builder.offerThinking({
        text: msg.reasoning_content,
        signature: msg.reasoning_signature,
        redacted: msg.reasoning_redacted,
      });

      if (textContent) {
        builder.addAssistantText(textContent);
      }

      // Store tool uses in last assistant message
      if (toolUses.length > 0) {
        builder.addToolUses(
          toolUses.map((tc) =>
            tc.function
              ? { id: tc.id, name: tc.function.name, input: tc.function.arguments }
              : { id: tc.id, name: tc.name, input: tc.input }
          )
        );
      }
    }
  }

  return systemTurnSplit;
}

/** OpenAI's `response_format` (JSON schema / JSON object) as Kiro's instruction, or "". */
function kiroJsonOutputInstruction(responseFormat: unknown): string {
  const rf = responseFormat as
    { type?: unknown; json_schema?: { schema?: unknown } } | null | undefined;
  if (!rf || typeof rf !== "object") return "";
  if (rf.type === "json_schema" && rf.json_schema?.schema) {
    return kiroJsonInstruction("json_schema", rf.json_schema.schema);
  }
  if (rf.type === "json_object") return kiroJsonInstruction("json_object");
  return "";
}

/**
 * Resolve the Kiro effort level for a request, or "" when no reasoning was asked
 * for. Effort sources, in priority order:
 *   1. OpenAI-style `reasoning_effort`
 *   2. Anthropic adaptive-thinking `output_config.effort` (the canonical field)
 *   3. Anthropic `thinking` block — `{type:"enabled", budget_tokens}` mapped to a
 *      level via {@link effortFromBudget}; `{type:"adaptive"}` (no explicit
 *      effort) defaults to `high`, matching Anthropic's documented default
 *      (omitting `effort` ≡ `high`).
 * OpenAI's `minimal` collapses to `low` (Kiro has no `minimal`).
 */
function resolveKiroEffort(body: Record<string, unknown>): string {
  let effort = typeof body.reasoning_effort === "string" ? body.reasoning_effort.toLowerCase() : "";

  if (!effort) {
    const outputConfig = body.output_config as Record<string, unknown> | undefined;
    if (
      outputConfig &&
      typeof outputConfig === "object" &&
      typeof outputConfig.effort === "string"
    ) {
      effort = outputConfig.effort.toLowerCase();
    }
  }

  if (!effort) {
    const thinking = body.thinking as Record<string, unknown> | undefined;
    if (thinking && typeof thinking === "object") {
      if (thinking.type === "enabled") {
        effort = effortFromBudget(Number(thinking.budget_tokens) || 0);
      } else if (thinking.type === "adaptive") {
        effort = "high";
      }
    }
  }

  return kiroEffortLevel(effort);
}

/** Map an Anthropic `thinking.budget_tokens` to a coarse Kiro effort level. */
function effortFromBudget(budget: number): string {
  if (budget >= 32000) return "high";
  if (budget >= 16000) return "medium";
  if (budget > 0) return "low";
  return "";
}

/**
 * `thinking.budget_tokens` when it, not a named effort, sets how long the model thinks; on the
 * Claude path through OpenAI chunks, the budget claude-to-openai carried (`_kiroThinkingBudget`).
 */
function clientThinkingBudget(body: Record<string, unknown>): number | undefined {
  const carried = Number(body._kiroThinkingBudget);
  if (carried > 0) return carried;
  if (typeof body.reasoning_effort === "string" && body.reasoning_effort) return undefined;
  const outputConfig = body.output_config as Record<string, unknown> | undefined;
  if (typeof outputConfig?.effort === "string" && outputConfig.effort) return undefined;
  const thinking = body.thinking as Record<string, unknown> | undefined;
  if (thinking?.type !== "enabled") return undefined;
  const budget = Number(thinking.budget_tokens);
  return budget > 0 ? Math.floor(budget) : undefined;
}

function isKiroThinkingSwitchedOff(body: Record<string, unknown>): boolean {
  if (typeof body.reasoning_effort === "string") {
    return body.reasoning_effort.toLowerCase() === "none";
  }
  const thinking = body.thinking as Record<string, unknown> | undefined;
  return !!thinking && typeof thinking === "object" && thinking.type === "disabled";
}

/** Tool names of the assistant tool calls (and Anthropic-style tool_use blocks) in `messages`. */
function historyToolNames(messages): string[] {
  const names: string[] = [];
  for (const msg of messages) {
    if (msg?.role !== "assistant") continue;
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        names.push(tc?.function?.name || tc?.name);
      }
    }
    // Anthropic-style assistant blocks: content:[{type:"tool_use", name, ...}]
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block?.type === "tool_use") {
          names.push(block.name);
        }
      }
    }
  }
  return names;
}

/** OpenAI's `tool_choice` ("auto", "none", "required", a named function) for Kiro's instruction. */
function openAIToolChoice(choice): KiroToolChoice | undefined {
  if (choice === "none") return { kind: "none" };
  if (choice === "required") return { kind: "any" };
  const name = choice?.function?.name;
  if (choice?.type === "function" && typeof name === "string" && name)
    return { kind: "tool", name };
  return undefined;
}

/**
 * Build Kiro payload from OpenAI format
 */
export function buildKiroPayload(model, body, stream, credentials) {
  void stream;
  const messages = body.messages || [];
  const tools = body.tools || [];
  // Kiro ignores `inferenceConfig.maxTokens` and has no stop sequences: the executor applies
  // the client's values to the answer (`_clientLimits`).
  const clientStop = (Array.isArray(body.stop) ? body.stop : [body.stop]).filter(
    (s: unknown): s is string => typeof s === "string" && s.length > 0
  );
  const payload = assembleKiroPayload(
    model,
    {
      tools,
      historyToolNames: () => (tools.length === 0 ? historyToolNames(messages) : []),
      buildTurns: (builder) => convertMessages(messages, builder),
      maxTokens: body.max_tokens ?? body.max_completion_tokens,
      temperature: body.temperature,
      topP: body.top_p,
      jsonInstruction: kiroJsonOutputInstruction(body.response_format),
      toolChoice: openAIToolChoice(body.tool_choice),
      oneToolCall: body.parallel_tool_calls === false,
      effort: resolveKiroEffort(body),
      thinkingBudget: clientThinkingBudget(body),
      thinkingOff: isKiroThinkingSwitchedOff(body),
      clientStop,
      clientMaxTokens: Number(body.max_tokens ?? body.max_completion_tokens),
    },
    credentials
  );
  keepNamespaceToolIdentities(body, payload);
  return payload;
}

/**
 * A Responses request reaches Kiro through the OpenAI format: that step flattens each namespace
 * tool to one qualified name (`functions__exec`) and keeps the `{namespace, name}` pairs on its
 * result, off the wire. The Kiro payload is a new object, so the pairs go onto it the same way;
 * without them the client gets the flattened name back and cannot run the call. No other request
 * that reaches this step carries such a map.
 */
function keepNamespaceToolIdentities(body, payload): void {
  const identities = body?._toolNameMap;
  if (!(identities instanceof Map) || identities.size === 0) return;
  if (!payload || typeof payload !== "object") return;
  // Only `{namespace, name}` pairs: a name map of another kind must not pass for one.
  for (const identity of identities.values()) {
    if (typeof identity?.namespace !== "string" || typeof identity?.name !== "string") return;
  }
  Object.defineProperty(payload, "_toolNameMap", {
    value: identities,
    enumerable: false,
    configurable: true,
    writable: true,
  });
}

register(FORMATS.OPENAI, FORMATS.KIRO, buildKiroPayload, null);
