import { register } from "../registry.ts";
import { FORMATS } from "../formats.ts";
// CLAUDE_SYSTEM_PROMPT import removed — no longer injected unconditionally
import { supportsClaudeMaxEffort, supportsXHighEffort } from "../../config/providerModels.ts";
import { adjustMaxTokens } from "../helpers/maxTokensHelper.ts";
import { normalizeClaudeToolInputSchema, sanitizeToolId } from "../helpers/schemaCoercion.ts";
import { safeParseJSON } from "../helpers/jsonUtil.ts";
import { applyKimiCodingThinking, createClaudeTailCacheControl } from "../helpers/claudeHelper.ts";
import {
  getDefaultThinkingBudget,
  isAdaptiveThinkingOnly,
} from "../../../src/shared/constants/modelSpecs.ts";
import { fitThinkingToMaxTokens } from "./openai-to-claude/thinkingBudget.ts";
import { normalizeToolResultImages } from "./openai-to-claude/imageBlocks.ts";
import { enforceToolResultAdjacency } from "./openai-to-claude/toolResultAdjacency.ts";
import { resolveToolResultId } from "./openai-to-claude/sanitizeToolResultId.ts";
import { unwrapOpenAIToolDefinition } from "./openai-to-claude/unwrapToolDefinition.ts";
import { invalidRequestError } from "../helpers/claudeRequestParts.ts";
import { parseBase64DataUrl } from "../helpers/dataUrl.ts";

const NULL_CONTENT_ENTRY = "Invalid request: a message's content holds a null entry.";

// Reasoning-effort levels Anthropic accepts on `output_config.effort`. Used to steer
// adaptive-only Claude models (Opus 4.7+/Fable 5) without ever emitting a manual budget.
const ADAPTIVE_EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);

// Budget for `thinking: { type: "enabled" }` sent without a positive budget_tokens (the
// DeepSeek/GLM-style shape) when the model has no default of its own. 1024 is Anthropic's
// minimum, so the request stays valid without taking much of the output allowance.
const FALLBACK_ENABLED_THINKING_BUDGET = 1024;

// Prefix for Claude OAuth tool names to avoid conflicts
// Can be disabled per-request via body._disableToolPrefix = true
export const CLAUDE_OAUTH_TOOL_PREFIX = "proxy_";
const CLAUDE_TOOL_CHOICE_REQUIRED = "an" + "y";
// The tool names the Messages API accepts.
const CLAUDE_TOOL_NAME = /^[a-zA-Z0-9_-]{1,128}$/;
const COPILOT_REASONING_SUMMARY_MARKER = "_trouteaiCopilotReasoningSummary";

function wantsCopilotSummarizedThinking(body: Record<string, unknown> | null | undefined): boolean {
  return body?.[COPILOT_REASONING_SUMMARY_MARKER] === "summarized";
}

function applyCopilotSummarizedThinkingDisplay(
  thinking: Record<string, unknown> | undefined,
  body: Record<string, unknown> | null | undefined
): Record<string, unknown> | undefined {
  if (!thinking || !wantsCopilotSummarizedThinking(body) || thinking.type === "disabled") {
    return thinking;
  }
  return {
    ...thinking,
    display: "summarized",
  };
}

// Thinking-budget fitting extracted to a pure leaf; re-exported for external
// importers (tests). Host also uses fitThinkingToMaxTokens internally.
export { fitThinkingToMaxTokens } from "./openai-to-claude/thinkingBudget.ts";

type ClaudeContentBlock = Record<string, unknown>;
type ClaudeMessage = {
  role: string;
  content: ClaudeContentBlock[];
};
type ClaudeSystemBlock = {
  type: string;
  text: string;
  cache_control?: { type: string; ttl?: string };
};
type ClaudeTool = {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  cache_control?: { type: string; ttl?: string };
  defer_loading?: boolean;
  strict?: boolean;
};

/**
 * The service refuses a cache marker inside `tool_result.content` ("cache_control may not be
 * specified within `tool_result.content`. Instead, place it directly on `tool_result`").
 * Remove every nested marker and return the first, for the caller to put on the tool_result.
 */
export function hoistNestedToolResultCacheControl(content: unknown): {
  content: unknown;
  cacheControl: unknown;
} {
  if (!Array.isArray(content)) return { content, cacheControl: undefined };
  let cacheControl: unknown;
  let found = false;
  const cleaned = content.map((block) => {
    if (!block || typeof block !== "object") return block;
    const rec = block as Record<string, unknown>;
    if (rec.cache_control === undefined) return block;
    found = true;
    const { cache_control, ...rest } = rec;
    if (cacheControl === undefined) cacheControl = cache_control;
    return rest;
  });
  return { content: found ? cleaned : content, cacheControl };
}

/**
 * Recursively strips empty text blocks from content arrays.
 * Anthropic returns 400 "text content blocks must be non-empty" when a
 * text block has text: "". Must also recurse into nested tool_result.content.
 */
export function stripEmptyTextBlocks(content: unknown[] | undefined): unknown[] {
  if (!Array.isArray(content)) return content ?? [];
  return content
    .filter((block: unknown) => {
      if (
        block &&
        typeof block === "object" &&
        (block as Record<string, unknown>).type === "text"
      ) {
        const text = (block as Record<string, unknown>).text;
        if (text === "" || text == null) return false;
      }
      return true;
    })
    .map((block: unknown) => {
      if (
        block &&
        typeof block === "object" &&
        (block as Record<string, unknown>).type === "tool_result" &&
        Array.isArray((block as Record<string, unknown>).content)
      ) {
        // Recurse into nested tool_result.content
        return {
          ...(block as Record<string, unknown>),
          content: stripEmptyTextBlocks((block as Record<string, unknown>).content as unknown[]),
        };
      }
      return block;
    });
}

/**
 * Normalize content to string form.
 * Handles both string and array-of-blocks forms (Cursor, Codex 2.x, etc.).
 */
export function normalizeContentToString(
  content: string | unknown[] | Record<string, unknown> | null | undefined
): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  // A single content block sent as a bare object (not wrapped in an array) keeps its text.
  const blocks = Array.isArray(content) ? content : [content];
  if (blocks.some((b) => b == null)) throw invalidRequestError(NULL_CONTENT_ENTRY);
  return (blocks as Array<Record<string, unknown>>)
    .filter((b) => b && b.type === "text")
    .map((b) => String(b.text ?? ""))
    .join("\n");
}

// Convert OpenAI request to Claude format
export function openaiToClaudeRequest(model, body, stream, credentials = null) {
  // Check if tool prefix should be disabled (configured per-provider or global)
  const disableToolPrefix = body?._disableToolPrefix === true;
  const routedProvider = credentials?._provider;
  const isKimiCoding = routedProvider === "kimi-coding" || routedProvider === "kimi-coding-apikey";

  // Tool name mapping for Claude OAuth (capitalizedName → originalName)
  const toolNameMap = new Map();
  const result: {
    [key: string]: unknown;
    model: string;
    max_tokens: number;
    stream: boolean;
    messages: ClaudeMessage[];
    system?: ClaudeSystemBlock[];
    tools?: ClaudeTool[];
    tool_choice?: Record<string, unknown> | string;
    thinking?: Record<string, unknown>;
    output_config?: Record<string, unknown>;
    _toolNameMap?: Map<string, string>;
  } = {
    model: model,
    max_tokens: adjustMaxTokens(body, { honorExplicitCap: true }),
    stream: stream,
    messages: [],
  };

  // Temperature
  //
  // Claude's Messages API rejects `temperature` when extended thinking is active.
  // Two cases where thinking is on:
  //   (a) Caller passes `body.thinking` or `body.reasoning_effort` (handled later —
  //       `result.thinking` becomes truthy, and we strip temperature at the end).
  //   (b) The request targets Claude OAuth (claude-code), which always sends
  //       `Anthropic-Beta: ...,interleaved-thinking-2025-05-14,...` in headers.
  //       The model is forced into thinking server-side, but neither `body.thinking`
  //       nor `result.thinking` will be set, so we detect this by model name. This
  //       affects claude-opus-4.x and claude-sonnet-4.x (the families that support
  //       extended thinking).
  //
  // For models that don't force thinking (haiku, older sonnets), preserve temperature.
  // Note: Opus 4.7+/Fable 5 already drop sampling params upstream of the translator via
  // the registry `unsupportedParams` strip; this covers the remaining 4.x families.
  // Only the OAuth provider (or an unknown one) forces thinking server-side; the API-key
  // `anthropic` provider and anthropic-compatible servers keep the caller's temperature.
  const modelForcesThinking =
    (routedProvider === undefined || routedProvider === null || routedProvider === "claude") &&
    /claude-(?:opus|sonnet)-4/i.test(String(model));
  if (body.temperature !== undefined && !modelForcesThinking) {
    result.temperature = body.temperature;
  }
  if (body.temperature === undefined && body.top_p !== undefined) {
    result.top_p = body.top_p;
  }
  // `stop: null` is how many OpenAI clients write "no stop"; `[null]` is a 400 upstream.
  const stopSequences = (Array.isArray(body.stop) ? body.stop : [body.stop]).filter(
    (value) => typeof value === "string" && value !== ""
  );
  if (stopSequences.length > 0) {
    result.stop_sequences = stopSequences;
  }

  // Thinking configuration
  // NOTE: computed BEFORE message-block conversion (below) so that
  // `getContentBlocksFromMessage` knows whether the outbound request actually has
  // extended thinking enabled — required to correctly gate the `redacted_thinking`
  // replay-placeholder injection. This block has no dependency on
  // `result.messages`/`toolNameMap`, so moving it earlier is safe.
  if (isKimiCoding) {
    applyKimiCodingThinking(result, body);
  } else if (body.thinking) {
    const thinkingType = body.thinking.type || "enabled";
    // Anthropic needs a positive budget_tokens for `enabled`; `{ type: "enabled" }` alone (or a
    // 0 budget) is a 400, so it gets the model's default budget.
    const budgetTokens =
      thinkingType === "enabled" && !(Number(body.thinking.budget_tokens) > 0)
        ? getDefaultThinkingBudget(model) || FALLBACK_ENABLED_THINKING_BUDGET
        : body.thinking.budget_tokens;
    result.thinking = {
      type: thinkingType,
      ...(budgetTokens && { budget_tokens: budgetTokens }),
      ...(body.thinking.max_tokens && { max_tokens: body.thinking.max_tokens }),
    };
  } else if (body.reasoning_effort) {
    // Convert OpenAI reasoning_effort to Claude thinking format
    // Clients like OpenCode send reasoning_effort via @ai-sdk/openai-compatible
    const requestedEffort = String(body.reasoning_effort).toLowerCase();
    const normalizedEffort =
      requestedEffort === "max" && !supportsClaudeMaxEffort(model)
        ? "high"
        : requestedEffort === "xhigh" && !supportsXHighEffort("claude", model)
          ? "high"
          : requestedEffort;
    if (isAdaptiveThinkingOnly(model)) {
      // Opus 4.7+/Fable 5 removed manual extended thinking: a fixed `budget_tokens`
      // (or `type:"enabled"`) is a hard 400. Steer EVERY level via adaptive +
      // output_config.effort instead of the budget buckets below. Unrecognized levels
      // leave thinking unset so the model keeps its adaptive default rather than 400ing
      // on an invalid effort value.
      if (ADAPTIVE_EFFORT_LEVELS.has(normalizedEffort)) {
        result.thinking = {
          type: "adaptive",
        };
        result.output_config = {
          ...(result.output_config || {}),
          effort: normalizedEffort,
        };
      }
    } else if (normalizedEffort === "max" || normalizedEffort === "xhigh") {
      result.thinking = {
        type: "adaptive",
      };
      result.output_config = {
        ...(result.output_config || {}),
        effort: normalizedEffort,
      };
    } else {
      const effortBudgetMap: Record<string, number> = {
        low: 1024,
        medium: 10240,
        high: 131072,
        max: 131072,
      };
      const budget = effortBudgetMap[normalizedEffort];
      if (budget !== undefined && budget > 0) {
        result.thinking = {
          type: "enabled",
          budget_tokens: budget,
        };
      }
    }
  }

  // A forced tool call (tool_choice "required" or a named tool) cannot be combined with
  // extended thinking: Anthropic answers 400. The forced choice is what the caller asked for,
  // so thinking goes. Kimi Coding sets its own thinking rules above.
  if (!isKimiCoding && body.tool_choice) {
    // allowed_tools in mode "required" becomes a forced choice too (a named tool or any) when
    // the request declares tools; convertOpenAIToolChoice alone reads it as auto.
    const allowedChoice = extractAllowedTools(body.tool_choice);
    const forced = allowedChoice
      ? allowedChoice.required && Array.isArray(body.tools) && body.tools.length > 0
        ? { type: CLAUDE_TOOL_CHOICE_REQUIRED }
        : { type: "auto" }
      : convertOpenAIToolChoice(body.tool_choice, disableToolPrefix);
    const forcedType = (forced as Record<string, unknown>).type;
    if (forcedType && forcedType !== "auto" && forcedType !== "none") delete result.thinking;
  }

  // Fit thinking budget within the model's output cap and ensure
  // max_tokens > budget_tokens for all thinking configurations.
  // Replaces the previous unconditional `budget + 8192` inflation, which
  // could exceed model caps (e.g. Opus 4.7's 128000 ceiling) and trigger
  // HTTP 400 from Anthropic.
  if (!isKimiCoding) {
    const fitted = fitThinkingToMaxTokens(
      model,
      Number(result.max_tokens) || 0,
      result.thinking,
      typeof routedProvider === "string" ? routedProvider : null
    );
    result.max_tokens = fitted.maxTokens;
    if (fitted.thinking === undefined) {
      delete result.thinking;
    } else {
      result.thinking = applyCopilotSummarizedThinkingDisplay(fitted.thinking, body);
    }
  }

  delete result[COPILOT_REASONING_SUMMARY_MARKER];

  // Final guard: Claude rejects `temperature` whenever extended thinking is
  // enabled. If `result.thinking` was set above from `body.thinking` or
  // `body.reasoning_effort` (manual budget or adaptive effort), drop temperature
  // defensively. The model-name strip earlier already covers Claude OAuth's
  // forced-thinking case (claude-opus-4.x / claude-sonnet-4.x).
  // `thinking: { type: "disabled" }` turns thinking off, so temperature is allowed there.
  if (result.thinking && result.thinking.type !== "disabled" && result.temperature !== undefined) {
    delete result.temperature;
  }

  // Whether the OUTBOUND request actually has extended thinking enabled. Anthropic's
  // schema only requires a precursor thinking/redacted_thinking block before a tool_use
  // block when thinking mode is active for THIS request — never unconditionally.
  const thinkingEnabledForRequest = Boolean(result.thinking) && result.thinking.type !== "disabled";

  // Messages
  const systemParts = [];

  if (body.messages && Array.isArray(body.messages)) {
    // Extract system messages (handle both string and array content)
    // Also treat "developer" role as system — OpenAI Responses API uses developer role
    // for system-level instructions, and it must reach the Claude system field, not become an assistant turn.
    for (const msg of body.messages) {
      if (msg.role === "system" || msg.role === "developer") {
        const text =
          typeof msg.content === "string" ? msg.content : normalizeContentToString(msg.content);
        // Anthropic rejects an empty text block (400), so an empty system turn adds nothing.
        if (text) systemParts.push(text);
      }
    }

    // Filter out system/developer messages for separate processing
    const nonSystemMessages = body.messages.filter(
      (m) => m.role !== "system" && m.role !== "developer"
    );

    // Process messages with merging logic
    // CRITICAL: tool_result must be in separate message immediately after tool_use
    let currentRole: string | undefined = undefined;
    let currentParts: ClaudeContentBlock[] = [];

    const flushCurrentMessage = () => {
      if (currentRole && currentParts.length > 0) {
        result.messages.push({ role: currentRole, content: currentParts });
        currentParts = [];
      }
    };

    // tool_use ids of the latest assistant turn still waiting for a result; an id-less tool
    // result takes the oldest of them instead of being dropped.
    let pendingToolUseIds: string[] = [];

    for (const msg of nonSystemMessages) {
      const newRole = msg.role === "user" || msg.role === "tool" ? "user" : "assistant";
      const blocks = getContentBlocksFromMessage(
        msg,
        toolNameMap,
        disableToolPrefix,
        thinkingEnabledForRequest,
        isKimiCoding,
        pendingToolUseIds
      );
      if (newRole === "assistant") {
        pendingToolUseIds = blocks.filter((b) => b.type === "tool_use").map((b) => String(b.id));
      }
      const hasToolUse = blocks.some((b) => b.type === "tool_use");
      const hasToolResult = blocks.some((b) => b.type === "tool_result");

      // Separate tool_result from other content
      if (hasToolResult) {
        const toolResultBlocks = blocks.filter((b) => b.type === "tool_result");
        const otherBlocks = blocks.filter((b) => b.type !== "tool_result");

        flushCurrentMessage();

        if (toolResultBlocks.length > 0) {
          result.messages.push({ role: "user", content: toolResultBlocks });
        }

        if (otherBlocks.length > 0) {
          currentRole = newRole;
          currentParts.push(...otherBlocks);
        }
        continue;
      }

      if (currentRole !== newRole) {
        flushCurrentMessage();
        currentRole = newRole;
      }

      currentParts.push(...blocks);

      if (hasToolUse) {
        flushCurrentMessage();
      }
    }

    flushCurrentMessage();

    // Remove assistant messages with empty content (can happen when all tool_use blocks were skipped)
    result.messages = result.messages.filter((msg) => {
      if (msg.role === "assistant" && Array.isArray(msg.content) && msg.content.length === 0) {
        return false;
      }
      return true;
    });

    result.messages = enforceToolResultAdjacency(result.messages);

    // Add cache_control to last assistant message
    for (let i = result.messages.length - 1; i >= 0; i--) {
      const message = result.messages[i];
      if (
        message.role === "assistant" &&
        Array.isArray(message.content) &&
        message.content.length > 0
      ) {
        const lastBlock = message.content[message.content.length - 1];
        if (lastBlock) {
          lastBlock.cache_control = createClaudeTailCacheControl(routedProvider);
          break;
        }
      }
    }
  }

  const allowedTools = extractAllowedTools(body.tool_choice);

  // Tools - convert from OpenAI format to Claude format with prefix for OAuth
  if (body.tools && Array.isArray(body.tools)) {
    result.tools = body.tools
      .map((tool) => {
        if (tool == null) throw invalidRequestError("Invalid request: tools holds a null entry.");
        // Unwrap spec, bare `{ function }` and Chat Completions `{ type: "custom", custom }`
        // tools; reading the name off the wrapper itself silently dropped the tool.
        const toolData = unwrapOpenAIToolDefinition(tool);
        const originalName = typeof toolData.name === "string" ? toolData.name.trim() : "";

        if (!originalName) {
          return null;
        }

        // Claude OAuth requires prefixed tool names to avoid conflicts
        // When prefix is disabled (non-Claude backends), use original name
        const toolName = disableToolPrefix ? originalName : CLAUDE_OAUTH_TOOL_PREFIX + originalName;

        // Store mapping for response translation (prefixed → original)
        if (!disableToolPrefix) {
          toolNameMap.set(toolName, originalName);
        }

        // Normalize input_schema: Anthropic requires `properties` when type is "object".
        // MCP tools (e.g. pencil, computer_use) may omit properties on object-type schemas.
        const rawSchema = (toolData.parameters ||
          toolData.input_schema || { type: "object", properties: {}, required: [] }) as Record<
          string,
          unknown
        >;
        const withProperties =
          rawSchema.type === "object" && !rawSchema.properties
            ? { ...rawSchema, properties: {} }
            : rawSchema;
        // Anthropic refuses anyOf/oneOf/allOf at the root of input_schema before inference.
        const normalizedSchema = normalizeClaudeToolInputSchema(withProperties);

        return {
          name: toolName,
          description: typeof toolData.description === "string" ? toolData.description : "",
          input_schema: normalizedSchema,
          // Claude tools take `strict` (inputs that match the schema); dropping it relaxed the
          // schema enforcement the client asked for.
          ...(toolData.strict === true ? { strict: true } : {}),
        };
      })
      .filter((tool): tool is ClaudeTool => Boolean(tool));

    // Filter out tools with empty names (would cause Claude 400 error)
    result.tools = result.tools.filter((tool) => tool.name && tool.name?.trim());

    // OpenAI `allowed_tools` limits which declared tools may be called. Claude has no such
    // tool_choice, so the declared tools are narrowed instead (when any of them is named).
    if (allowedTools) {
      const clientNameOf = (tool: ClaudeTool) => toolNameMap.get(tool.name) ?? tool.name;
      const allowed = result.tools.filter((tool) => allowedTools.names.has(clientNameOf(tool)));
      if (allowed.length > 0) {
        result.tools = allowed;
        allowedTools.keptWireNames = allowed.map((tool) => tool.name);
      }
    }

    // Cache breakpoint on the last non-defer-loading tool — Anthropic
    // rejects cache_control on defer_loading tools.
    for (let i = result.tools.length - 1; i >= 0; i--) {
      if (!result.tools[i].defer_loading) {
        result.tools[i].cache_control = { type: "ephemeral", ttl: "1h" };
        break;
      }
    }
  }

  // Tool choice
  if (allowedTools) {
    // Without tools there is nothing to choose from: no tool_choice (Claude refuses one alone).
    if (Array.isArray(result.tools) && result.tools.length > 0) {
      result.tool_choice = convertAllowedToolsChoice(allowedTools);
    }
  } else if (body.tool_choice) {
    result.tool_choice = convertOpenAIToolChoice(body.tool_choice, disableToolPrefix);
  }
  // parallel_tool_calls:false -> disable_parallel_tool_use (not allowed with type "none")
  if (
    (body as Record<string, unknown>).parallel_tool_calls === false &&
    Array.isArray(result.tools) &&
    result.tools.length > 0
  ) {
    const tc = (result.tool_choice as Record<string, unknown>) || { type: "auto" };
    if (tc.type !== "none") result.tool_choice = { ...tc, disable_parallel_tool_use: true };
  }

  // Anthropic answers 400 "must define tools" when the history holds tool_use blocks but the
  // request declares no tools (an agent that loads its tools late, a summary call). Each called
  // tool is declared as a stub and calling is switched off. Names Anthropic would reject are
  // skipped.
  if (!result.tools?.length) {
    const stubNames = new Set<string>();
    for (const message of result.messages) {
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block.type === "tool_use" && typeof block.name === "string") {
          if (CLAUDE_TOOL_NAME.test(block.name)) stubNames.add(block.name);
        }
      }
    }
    if (stubNames.size > 0) {
      result.tools = [...stubNames].map((name) => ({
        name,
        description: "Called earlier in this conversation; not available now.",
        input_schema: { type: "object", properties: {} },
      }));
      result.tool_choice = { type: "none" };
    }
  }

  // response_format: inject JSON structured output instruction into system prompt.
  // Claude doesn't natively support response_format, so we insert a system-level instruction.
  // NOTE: systemParts are consumed later (after this block) — they're accumulated here.
  if (body.response_format) {
    const fmt = body.response_format;
    if (fmt.type === "json_schema" && fmt.json_schema?.schema) {
      const schemaJson = JSON.stringify(fmt.json_schema.schema, null, 2);
      systemParts.push(
        `You must respond with valid JSON that strictly follows this JSON schema:\n\`\`\`json\n${schemaJson}\n\`\`\`\nRespond ONLY with the JSON object, no other text.`
      );
    } else if (fmt.type === "json_object") {
      systemParts.push(
        "You must respond with valid JSON. Respond ONLY with a JSON object, no other text."
      );
    }
  }

  // System messages and cache_control
  // Preserve body.system when present (Claude Code sends system as native
  // Anthropic array through the /chat/completions endpoint). Without this, the system
  // prompt is silently dropped when no role="system" messages exist in body.messages.
  if (systemParts.length > 0) {
    const systemText = systemParts.join("\n");
    const systemBlock = {
      type: "text",
      text: systemText,
      cache_control: { type: "ephemeral", ttl: "1h" },
    };
    // Merge with existing body.system if present
    if (Array.isArray(body.system)) {
      result.system = [...body.system, systemBlock];
    } else if (typeof body.system === "string" && body.system.length > 0) {
      result.system = [{ type: "text", text: body.system }, systemBlock];
    } else {
      result.system = [systemBlock];
    }
  } else if (body.system) {
    // No role="system" messages, but body.system exists — pass through as-is
    result.system = Array.isArray(body.system)
      ? body.system
      : [{ type: "text", text: String(body.system) }];
  }

  // Attach toolNameMap to result for response translation
  if (toolNameMap.size > 0) {
    result._toolNameMap = toolNameMap;
  }

  // Empty-messages guard. Claude's Messages API rejects an empty `messages`
  // array with `400 messages: at least one message is required`. This happens
  // when the incoming OpenAI request carried only `system`/`developer` turns
  // (e.g. an all-system compaction or title-generation request from a client
  // like OpenCode): those are hoisted into `result.system` above, leaving
  // `messages` empty. Synthesize a minimal user turn so the request stays
  // valid — the system instructions still drive the response.
  if (result.messages.length === 0) {
    result.messages.push({ role: "user", content: [{ type: "text", text: "." }] });
  }

  return result;
}

// Get content blocks from single message
function getContentBlocksFromMessage(
  msg,
  toolNameMap = new Map(),
  disableToolPrefix = false,
  thinkingEnabledForRequest = false,
  isKimiCoding = false,
  pendingToolUseIds: string[] = []
) {
  const blocks = [];

  if (msg.role === "tool") {
    const sanitizedToolUseId = resolveToolResultId(msg.tool_call_id, pendingToolUseIds);
    if (!sanitizedToolUseId) return blocks;
    // Strip empty text blocks from nested tool_result content to avoid Anthropic 400, and turn
    // OpenAI image_url parts into Claude image blocks (as in a user turn).
    const toolContent = normalizeToolResultImages(
      Array.isArray(msg.content) ? stripEmptyTextBlocks(msg.content) : msg.content
    );
    const hoisted = hoistNestedToolResultCacheControl(toolContent);
    const cacheControl = msg.cache_control !== undefined ? msg.cache_control : hoisted.cacheControl;
    blocks.push({
      type: "tool_result",
      tool_use_id: sanitizedToolUseId,
      content: hoisted.content,
      // Some strict Anthropic-format proxies refuse a tool_result without is_error. An OpenAI
      // tool message has no such flag, so it is false unless the caller set it.
      is_error: msg.is_error === true,
      ...(cacheControl !== undefined && { cache_control: cacheControl }),
    });
  } else if (msg.role === "user") {
    if (typeof msg.content === "string") {
      if (msg.content) {
        blocks.push({ type: "text", text: msg.content });
      }
    } else if (msg.content && typeof msg.content === "object") {
      // Accept a single content block sent as a bare object, not just an array, so its text
      // (or tool_result/image) is not silently dropped.
      const parts = Array.isArray(msg.content) ? msg.content : [msg.content];
      for (const part of parts) {
        if (part == null) throw invalidRequestError(NULL_CONTENT_ENTRY);
        if (part.type === "text" && part.text) {
          blocks.push({ type: "text", text: part.text });
        } else if (part.type === "tool_result") {
          // An id-less tool_result takes the oldest waiting tool_use; it is skipped only when
          // nothing waits (it would be useless and may cause errors).
          const toolUseId = resolveToolResultId(part.tool_use_id, pendingToolUseIds);
          if (!toolUseId) continue;
          // Strip empty text blocks from nested content before passing to Anthropic; OpenAI
          // image_url parts become Claude image blocks, as in the role:"tool" branch.
          const resultContent = normalizeToolResultImages(
            Array.isArray(part.content) ? stripEmptyTextBlocks(part.content) : part.content
          );
          const hoisted = hoistNestedToolResultCacheControl(resultContent);
          const cacheControl =
            part.cache_control !== undefined ? part.cache_control : hoisted.cacheControl;
          blocks.push({
            type: "tool_result",
            tool_use_id: toolUseId,
            content: hoisted.content,
            is_error: part.is_error === true,
            ...(cacheControl !== undefined && { cache_control: cacheControl }),
          });
        } else if (part.type === "image_url") {
          const url = part.image_url?.url;
          if (typeof url !== "string") {
            throw invalidRequestError("Invalid request: an image_url part has no url text.");
          }
          const dataUrl = parseBase64DataUrl(url);
          if (dataUrl) {
            blocks.push({
              type: "image",
              source: { type: "base64", media_type: dataUrl.mediaType, data: dataUrl.data },
            });
          } else if (typeof url === "string" && url.trim()) {
            blocks.push({
              type: "image",
              source: { type: "url", url },
            });
          }
        } else if (part.type === "image" && part.source) {
          blocks.push({ type: "image", source: part.source });
        } else if (part.type === "image" && typeof part.image === "string") {
          // AI SDK-style image part: { type: "image", image: "data:...;base64,..." }
          const url = part.image;
          const dataUrl = parseBase64DataUrl(url);
          if (dataUrl) {
            blocks.push({
              type: "image",
              source: { type: "base64", media_type: dataUrl.mediaType, data: dataUrl.data },
            });
          } else if (url.trim()) {
            blocks.push({ type: "image", source: { type: "url", url } });
          }
        } else if (part.type === "file" && (part.file?.file_data || part.file?.data)) {
          // OpenAI Chat Completions file block:
          // {type:"file", file:{filename, file_data:"data:<mime>;base64,..."}}.
          // Map PDFs to a Claude document block and image mimes to an image block so the
          // attachment reaches the model instead of being silently dropped. Claude has no
          // native video input, so non-pdf/non-image files are skipped here.
          const fileData = part.file.file_data || part.file.data;
          const fileUrl = parseBase64DataUrl(fileData);
          if (fileUrl) {
            const mediaType = fileUrl.mediaType;
            if (mediaType === "application/pdf") {
              blocks.push({
                type: "document",
                source: { type: "base64", media_type: mediaType, data: fileUrl.data },
                ...(part.file.filename ? { title: part.file.filename } : {}),
              });
            } else if (mediaType.startsWith("image/")) {
              blocks.push({
                type: "image",
                source: { type: "base64", media_type: mediaType, data: fileUrl.data },
              });
            }
          } else if (typeof fileData === "string" && /^https?:\/\//i.test(fileData)) {
            blocks.push({
              type: "document",
              source: { type: "url", url: fileData },
              ...(part.file.filename ? { title: part.file.filename } : {}),
            });
          }
        }
      }
    }
  } else if (msg.role === "assistant") {
    if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part.type === "text" && part.text) {
          blocks.push({ type: "text", text: part.text });
        } else if (part.type === "thinking" || part.type === "redacted_thinking") {
          // Thinking blocks with signature:"" (empty string) come from non-Anthropic
          // providers (codex/gpt-5.x).  Anthropic rejects replayed `thinking` blocks that
          // carry a foreign or fabricated signature with HTTP 400.  Fabricating a default
          // signature (the old behaviour) made the poisoning permanent: once a codex-served
          // turn introduced a `signature:""` thinking block, every subsequent Anthropic leg
          // attempt 400'd and the router silently fell back to codex forever.
          //
          // Fix: strip thinking blocks whose signature is the empty string — that explicit
          // empty value is the hallmark of a synthesized block from a non-Anthropic provider.
          // Thinking blocks with `signature: undefined` (field absent) are kept as they are.
          if (part.type === "thinking" && part.signature === "") {
            continue; // drop — synthesized by non-Anthropic provider, no valid signature
          }
          if (part.type === "redacted_thinking" && part.data === "") {
            continue; // drop — same: empty data from non-Anthropic provider
          }
          // A block without a signature is kept without one: an Anthropic target drops it
          // (prepareClaudeRequest), other Claude-format targets use its text.
          blocks.push({ ...part });
        } else if (part.type === "tool_use") {
          // Tool name already has prefix from tool declarations, keep as-is
          // CRITICAL: Skip tool_use blocks with empty name (causes Claude 400 error)
          if (part.name && typeof part.name !== "string") {
            throw invalidRequestError("Invalid request: the name of a tool_use block is not text.");
          }
          if (part.name && part.name.trim()) {
            if (part.id != null && typeof part.id !== "string") {
              throw invalidRequestError("Invalid request: the id of a tool_use block is not text.");
            }
            blocks.push({
              type: "tool_use",
              id: sanitizeToolId(part.id),
              name: part.name,
              input: part.input,
            });
          }
        }
      }
    } else if (msg.content) {
      const text = typeof msg.content === "string" ? msg.content : extractTextContent(msg.content);
      if (text) {
        blocks.push({ type: "text", text });
      }
    }

    if (msg.tool_calls && Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (tc.type === "function") {
          // CRITICAL: Skip tool_calls with empty function name (causes Claude 400 error)
          const fnName = tc.function?.name;
          if (fnName && typeof fnName !== "string") {
            throw invalidRequestError("Invalid request: the name of a tool call is not text.");
          }
          if (!fnName || !fnName.trim()) continue;

          // Apply prefix to tool name (skip if disabled)
          const toolName = disableToolPrefix ? fnName : CLAUDE_OAUTH_TOOL_PREFIX + fnName;
          blocks.push({
            type: "tool_use",
            id: sanitizeToolId(tc.id),
            name: toolName,
            input: parseToolInput(tc.function?.arguments),
          });
        }
      }
    }

    // Add reasoning_content as a replay placeholder (OpenAI extended thinking format) —
    // ONLY when Anthropic's schema actually requires a precursor thinking block: the
    // outbound request has extended thinking enabled AND this assistant turn contains a
    // tool_use block (Anthropic rejects a tool_use turn without a preceding
    // thinking/redacted_thinking block when thinking is active). Note:
    // reasoning_content carries NO real Claude signature. Emitting a `thinking` block
    // with the fabricated DEFAULT signature makes Anthropic reject the replay with 400
    // "Invalid signature in thinking block" — and claudeHelper's latest-assistant guard
    // (prepareClaudeRequest) preserves it verbatim, so the fake signature leaks
    // upstream. Emit a signature-less redacted_thinking block instead (the same shape
    // prepareClaudeRequest produces for Anthropic-native replay, gated the same way at
    // claudeHelper.ts `thinkingEnabled && !hasThinking && hasToolUse`); Anthropic
    // accepts it without signature validation and non-Anthropic Claude-shape upstreams
    // re-hydrate the real text downstream from reasoningCache.
    // Injecting this unconditionally — for ANY assistant turn carrying
    // reasoning_content, regardless of tool_use or thinking state — fabricates a content
    // block the client never sent. Some upstream clients (reported: Claude Sonnet 5 via
    // the "Pi" harness) detect the extra block and refuse the turn as prompt injection.
    // Drop reasoning_content silently when it is not required by the schema, mirroring
    // how other echo-only fields are dropped (see OPENAI_INCOMPATIBLE_ECHO_FIELDS).
    const hasThinkingBlock = blocks.some(
      (b) => b.type === "thinking" || b.type === "redacted_thinking"
    );
    const hasToolUseBlock = blocks.some((b) => b.type === "tool_use");
    if (isKimiCoding && typeof msg.reasoning_content === "string" && !hasThinkingBlock) {
      blocks.unshift({ type: "thinking", thinking: msg.reasoning_content });
    } else if (
      msg.reasoning_content &&
      thinkingEnabledForRequest &&
      hasToolUseBlock &&
      !hasThinkingBlock
    ) {
      // An unsigned marker: other Claude-format targets fill it with the cached reasoning
      // text; an Anthropic target drops it and switches manual thinking off for the turn.
      blocks.unshift({ type: "thinking", thinking: "" });
    }
  }

  return blocks;
}

// Convert OpenAI tool choice to Claude format
type AllowedTools = { required: boolean; names: Set<string>; keptWireNames: string[] };

// OpenAI `allowed_tools` comes as Chat Completions `{type:"allowed_tools", allowed_tools:{mode,
// tools}}` or Responses-style `{type:"allowed_tools", mode, tools}`; a tool entry names its tool
// in `function.name` or `name`.
function extractAllowedTools(choice: unknown): AllowedTools | null {
  if (!choice || typeof choice !== "object" || Array.isArray(choice)) return null;
  const record = choice as Record<string, unknown>;
  if (record.type !== "allowed_tools") return null;
  const spec =
    record.allowed_tools && typeof record.allowed_tools === "object"
      ? (record.allowed_tools as Record<string, unknown>)
      : record;
  const names = new Set<string>();
  for (const entry of Array.isArray(spec.tools) ? spec.tools : []) {
    if (!entry || typeof entry !== "object") continue;
    const fn = (entry as Record<string, unknown>).function as Record<string, unknown> | undefined;
    const name = fn?.name ?? (entry as Record<string, unknown>).name;
    if (typeof name === "string" && name.trim()) names.add(name.trim());
  }
  return { required: spec.mode === "required", names, keptWireNames: [] };
}

// A single kept tool is forced by its declared (wire) name, as the tools list spells it.
function convertAllowedToolsChoice(allowed: AllowedTools) {
  if (!allowed.required) return { type: "auto" };
  if (allowed.keptWireNames.length === 1) return { type: "tool", name: allowed.keptWireNames[0] };
  return { type: CLAUDE_TOOL_CHOICE_REQUIRED };
}

function convertOpenAIToolChoice(choice, disableToolPrefix = false) {
  // A forced tool_choice must name the same tool the `tools` list declares. Declared tools get
  // the OAuth prefix (unless disabled), so the forced name needs it too, or Anthropic rejects
  // the request for naming a tool that is not in the list. Skip a name that already carries it.
  const forcedName = (name: unknown) =>
    typeof name === "string" && !disableToolPrefix && !name.startsWith(CLAUDE_OAUTH_TOOL_PREFIX)
      ? CLAUDE_OAUTH_TOOL_PREFIX + name
      : name;
  if (!choice) return { type: "auto" };
  if (typeof choice === "object" && choice.type) {
    // OpenAI sends {type: "function", function: {name}} — convert to Claude {type: "tool", name}
    if (choice.type === "function" && choice.function?.name) {
      return { type: "tool", name: forcedName(choice.function.name) };
    }
    // Map OpenAI string types to Claude equivalents
    if (choice.type === "none") return { type: "none" };
    if (choice.type === "auto") return { type: "auto" };
    if (choice.type === "required" || choice.type === "any")
      return { type: CLAUDE_TOOL_CHOICE_REQUIRED };
    // If type is "tool" already (Claude-native), keep its other fields but prefix the name
    if (choice.type === "tool" && choice.name) return { ...choice, name: forcedName(choice.name) };
    // Fallback: unknown object type — default to auto to avoid 400 errors
    return { type: "auto" };
  }
  if (choice === "none") return { type: "none" };
  if (choice === "auto") return { type: "auto" };
  if (choice === "required") return { type: CLAUDE_TOOL_CHOICE_REQUIRED };
  if (typeof choice === "object" && choice.function) {
    return { type: "tool", name: forcedName(choice.function.name) };
  }
  return { type: "auto" };
}

// Extract text from content
function extractTextContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("\n");
  }
  return "";
}

// A tool_use input must be an object: Claude refuses a string, array, number or null
// ("input: Input should be a valid dictionary"). Arguments that are not a JSON object (empty,
// unparseable, "null", "[]", a scalar) become {}; an already-parsed object is kept, and an
// object encoded twice (a JSON string holding the JSON text) is decoded once more.
function parseToolInput(args: unknown): Record<string, unknown> {
  let parsed = typeof args === "string" ? safeParseJSON(args, null) : args;
  if (typeof parsed === "string") parsed = safeParseJSON(parsed, null);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

function stripCacheControl(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripCacheControl(item));
  }
  if (!value || typeof value !== "object") {
    return value;
  }

  const cleaned: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (key === "cache_control") continue;
    cleaned[key] = stripCacheControl(child);
  }
  return cleaned;
}

// OpenAI -> Claude format for Antigravity (without system prompt modifications)
function openaiToClaudeRequestForAntigravity(model, body, stream) {
  const result = stripCacheControl(openaiToClaudeRequest(model, body, stream)) as ReturnType<
    typeof openaiToClaudeRequest
  >;

  // Strip prefix from tool names for Antigravity (doesn't use Claude OAuth)
  if (result.tools && Array.isArray(result.tools)) {
    result.tools = result.tools.map((tool) => {
      if (tool.name && tool.name.startsWith(CLAUDE_OAUTH_TOOL_PREFIX)) {
        return {
          ...tool,
          name: tool.name.slice(CLAUDE_OAUTH_TOOL_PREFIX.length),
        };
      }
      return tool;
    });
  }

  // Strip prefix from tool_use in messages
  if (result.messages && Array.isArray(result.messages)) {
    result.messages = result.messages.map((msg) => {
      if (!msg.content || !Array.isArray(msg.content)) {
        return msg;
      }

      const updatedContent = msg.content.map((block) => {
        const blockType = typeof block.type === "string" ? block.type : "";
        const blockName = typeof block.name === "string" ? block.name : "";
        if (
          blockType === "tool_use" &&
          blockName &&
          blockName.startsWith(CLAUDE_OAUTH_TOOL_PREFIX)
        ) {
          return {
            ...block,
            name: blockName.slice(CLAUDE_OAUTH_TOOL_PREFIX.length),
          };
        }
        return block;
      });

      return { ...msg, content: updatedContent };
    });
  }

  return result;
}

// Export for use in other translators
export { openaiToClaudeRequestForAntigravity };

// Register
register(FORMATS.OPENAI, FORMATS.CLAUDE, openaiToClaudeRequest, null);
