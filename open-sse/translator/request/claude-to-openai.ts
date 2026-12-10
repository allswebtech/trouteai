import { register } from "../registry.ts";
import { FORMATS } from "../formats.ts";
import { adjustMaxTokens } from "../helpers/maxTokensHelper.ts";
import { chatStrictFrom } from "../helpers/toolStrict.ts";
import { meetsOpenAIStrictSchema } from "../helpers/openaiStrictSchema.ts";
import {
  anthropicClientToolSchema,
  claudeReasoningEffort,
  claudeThinkingBudget,
  claudeSystemText,
  normalizeToolSchema,
  readClaudeContent,
  stripAnthropicBillingHeader,
} from "../helpers/claudeRequestParts.ts";
import {
  INTERRUPTED_TOOL_RESULT,
  fillMissingToolResults,
  regroupToolResults,
} from "../helpers/toolResultOrder.ts";

type JsonRecord = Record<string, unknown>;
const TOOL_CHOICE_ANY = ["a", "n", "y"].join("");

function isClaudeServerWebSearchTool(tool: unknown): tool is JsonRecord {
  if (!tool || typeof tool !== "object" || Array.isArray(tool)) return false;
  const record = tool as JsonRecord;
  return (
    record.name === "web_search" &&
    typeof record.type === "string" &&
    /^web_search_\d{8}$/.test(record.type)
  );
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function convertClaudeServerWebSearchTool(tool: JsonRecord): JsonRecord {
  const allowedDomains = toStringArray(tool.allowed_domains);
  const blockedDomains = toStringArray(tool.blocked_domains);
  const filters: JsonRecord = {};
  if (allowedDomains.length > 0) filters.allowed_domains = allowedDomains;
  if (blockedDomains.length > 0) filters.blocked_domains = blockedDomains;

  return {
    type: "web_search",
    ...(Object.keys(filters).length > 0 ? { filters } : {}),
    ...(tool.user_location &&
    typeof tool.user_location === "object" &&
    !Array.isArray(tool.user_location)
      ? { user_location: tool.user_location }
      : {}),
  };
}

function hasClaudeServerWebSearchTool(tools: unknown): boolean {
  return Array.isArray(tools) && tools.some((tool) => isClaudeServerWebSearchTool(tool));
}

function shouldUseNativeResponsesWebSearch(credentials: unknown): boolean {
  return (
    credentials !== null &&
    typeof credentials === "object" &&
    !Array.isArray(credentials) &&
    (credentials as JsonRecord)._targetFormat === FORMATS.OPENAI_RESPONSES
  );
}

// Convert Claude request to OpenAI format
export function claudeToOpenAIRequest(model, body, stream, credentials: unknown = null) {
  // When the routed provider honors OpenAI-format cache_control breakpoints
  // (DashScope/alibaba, etc.) and the upstream caller requested preservation, keep
  // the client's cache_control markers on system + message text blocks instead of
  // collapsing them away during the Claude→OpenAI conversion.
  const preserveCacheControl =
    credentials !== null &&
    typeof credentials === "object" &&
    !Array.isArray(credentials) &&
    (credentials as JsonRecord)._preserveCacheControl === true;
  // Kiro takes earlier thinking back with its signature (assistantResponseMessage.reasoningContent,
  // checked by Kiro). Other OpenAI-format upstreams never see the extra field.
  const keepThinkingSignature =
    credentials !== null &&
    typeof credentials === "object" &&
    !Array.isArray(credentials) &&
    (credentials as JsonRecord)._targetFormat === FORMATS.KIRO;
  // OpenRouter takes `cache_control` on tool objects and on a lone text part, and the Bedrock
  // executor reads a lone part's marker as a cache point: for them a marked single text part
  // keeps its array form (Claude Code marks the last user turn so). The other providers keep
  // the string form.
  const routedProvider =
    credentials !== null && typeof credentials === "object" && !Array.isArray(credentials)
      ? (credentials as JsonRecord)._provider
      : null;
  const openRouterMarkers = preserveCacheControl && routedProvider === "openrouter";
  const keepMarkedParts =
    preserveCacheControl && (routedProvider === "openrouter" || routedProvider === "bedrock");

  const result: {
    model: string;
    messages: JsonRecord[];
    stream: unknown;
    [key: string]: unknown;
  } = {
    model: model,
    messages: [],
    stream: stream,
  };

  // Max tokens. On to Kiro the tool floor stays, as on the direct Claude -> Kiro path: Kiro's own
  // max-token fields and thinking length then match it, and the executor still cuts the answer
  // at the client's max_tokens.
  if (body.max_tokens) {
    result.max_tokens = adjustMaxTokens(body, { honorExplicitCap: !keepThinkingSignature });
  }

  // Temperature
  if (body.temperature !== undefined) {
    result.temperature = body.temperature;
  }
  if (body.top_p !== undefined) {
    result.top_p = body.top_p;
  }
  if (body.stop_sequences !== undefined) {
    result.stop = body.stop_sequences;
  }

  // System message
  if (body.system) {
    // When preserving cache_control for a caching-capable provider, and the client
    // tagged any system block, keep the array-of-blocks shape so the breakpoint
    // survives (DashScope reads cache_control off content blocks). Otherwise fall
    // back to the joined-string form expected by generic OpenAI providers.
    const systemHasCacheControl =
      preserveCacheControl &&
      Array.isArray(body.system) &&
      body.system.some((s) => s && typeof s === "object" && s.cache_control !== undefined);

    const systemContent = systemHasCacheControl
      ? body.system.map((s) => {
          // body.system may be a mixed array — handle string elements (and
          // null/non-object) defensively so we never drop text or throw.
          if (typeof s === "string") return { type: "text", text: stripAnthropicBillingHeader(s) };
          const rawText = s && typeof s === "object" ? (s as JsonRecord).text || "" : "";
          const block: JsonRecord = { type: "text", text: stripAnthropicBillingHeader(rawText) };
          if (s && typeof s === "object" && (s as JsonRecord).cache_control !== undefined) {
            block.cache_control = (s as JsonRecord).cache_control;
          }
          return block;
        })
      : claudeSystemText(body.system);

    if (systemHasCacheControl || systemContent) {
      result.messages.push({
        role: "system",
        content: systemContent,
      });
    }
  }

  // Convert messages
  if (body.messages && Array.isArray(body.messages)) {
    for (let i = 0; i < body.messages.length; i++) {
      const msg = body.messages[i];
      const converted = convertClaudeMessage(
        msg,
        preserveCacheControl,
        keepThinkingSignature,
        keepThinkingSignature,
        keepMarkedParts
      );
      if (converted) {
        // Hook context (Claude Code's SessionStart / PreToolUse) comes as role "system" in the
        // middle of the messages: valid for Anthropic, but OpenAI-compatible upstreams refuse a
        // system turn after the first message ("System message must be at the beginning"). So
        // one after the first message becomes "user", content unchanged. Kiro handles its own
        // system turns (and its prompt cache depends on their shape), so it keeps them.
        if (
          !keepThinkingSignature &&
          !Array.isArray(converted) &&
          converted.role === "system" &&
          result.messages.length > 0
        ) {
          converted.role = "user";
        }
        // Handle array of messages (multiple tool results)
        if (Array.isArray(converted)) {
          result.messages.push(...converted);
        } else {
          result.messages.push(converted);
        }
      }
    }
  }

  // Re-group every role:"tool" message immediately after the
  // assistant turn whose tool_calls issued it (dropping genuine orphans), then
  // fill placeholders for any tool_call left unanswered.
  result.messages = regroupToolResults(result.messages, OPENAI_TOOL_TURNS);

  // Fix missing tool responses - OpenAI requires every tool_call to have a response.
  // Runs after regrouping so real results are already adjacent and only a truly
  // unanswered tool_call receives a "[No response received]" placeholder.
  // For Kiro the placeholder says the call was interrupted, as a failed result (the error line
  // becomes Kiro's status "error", as on the direct path).
  fillMissingToolResults(result.messages, OPENAI_TOOL_TURNS, (id) => ({
    role: "tool",
    tool_call_id: id,
    content: keepThinkingSignature
      ? `[tool_error: true]\n${INTERRUPTED_TOOL_RESULT}`
      : "[No response received]",
  }));

  const useNativeResponsesWebSearch = shouldUseNativeResponsesWebSearch(credentials);

  // Tools
  if (body.tools && Array.isArray(body.tools)) {
    const normalizedTools = body.tools
      .map((tool) => {
        if (useNativeResponsesWebSearch && isClaudeServerWebSearchTool(tool)) {
          return convertClaudeServerWebSearchTool(tool);
        }

        if (!tool || typeof tool !== "object" || Array.isArray(tool)) return null;
        const record = tool as JsonRecord;
        const name = typeof record.name === "string" ? record.name.trim() : "";
        if (!name) return null; // skip tools with empty/invalid name

        // Kiro gets Anthropic's own client tools with their parameters.
        const parameters =
          (keepThinkingSignature ? anthropicClientToolSchema(record) : null) ??
          normalizeToolSchema(record.input_schema);
        return {
          type: "function",
          function: {
            name,
            description: typeof record.description === "string" ? record.description : "", // fix: never null
            parameters,
            // Only a boolean strict carries over; omitted stays omitted (non-strict on Chat).
            // strict true goes along only where OpenAI's strict mode takes the schema
            // (Anthropic's allows optional properties; OpenAI's would 400 every turn).
            ...(record.strict === true
              ? meetsOpenAIStrictSchema(parameters)
                ? { strict: true }
                : {}
              : chatStrictFrom(record)),
          },
          ...(openRouterMarkers && record.cache_control !== undefined
            ? { cache_control: record.cache_control }
            : {}),
        };
      })
      .filter((tool): tool is JsonRecord => Boolean(tool));

    if (normalizedTools.length > 0) {
      result.tools = normalizedTools;
    }
  }

  // Tool choice
  if (body.tool_choice) {
    result.tool_choice = convertToolChoice(
      body.tool_choice,
      useNativeResponsesWebSearch && hasClaudeServerWebSearchTool(body.tools)
    );
    if (
      typeof body.tool_choice === "object" &&
      body.tool_choice.disable_parallel_tool_use === true &&
      result.tools
    ) {
      result.parallel_tool_calls = false;
    }
  }

  // Structured output (`output_config.format`, e.g. Claude Code's JSON helper calls). Kiro has no
  // such field (its request schema allows thinking / effort / max_tokens only), so for Kiro it
  // goes on as OpenAI's response_format and becomes an instruction (openai-to-kiro.ts).
  const outputFormat = body.output_config?.format ?? body.output_format;
  if (keepThinkingSignature && outputFormat && typeof outputFormat === "object") {
    if (outputFormat.type === "json_schema" && outputFormat.schema) {
      result.response_format = {
        type: "json_schema",
        json_schema: { name: "response", schema: outputFormat.schema },
      };
    } else if (outputFormat.type === "json_object" || outputFormat.type === "json") {
      result.response_format = { type: "json_object" };
    }
  }

  // Reasoning effort: map Claude-side thinking controls to OpenAI reasoning_effort. An effort
  // "max" goes on as "max" (the dispatch sanitizer fits it to the provider). "Thinking off" and
  // between-tools thinking are kept only when the request continues to Kiro (openai -> kiro
  // step): Kiro's newest models think on their own unless told otherwise.
  const keepMaxEffort =
    credentials !== null &&
    typeof credentials === "object" &&
    (credentials as JsonRecord)._targetFormat === FORMATS.KIRO;
  const reasoningEffort = claudeReasoningEffort(body, keepMaxEffort);
  if (reasoningEffort) {
    result.reasoning_effort = reasoningEffort;
  }
  // On to Kiro: a thinking budget the client named (and no effort) is the length Kiro is asked,
  // as on the direct path; openai-to-kiro reads it.
  if (keepMaxEffort) {
    const budget = claudeThinkingBudget(body);
    if (budget !== undefined) result._kiroThinkingBudget = budget;
  }

  // Keep a client-sent tier across the step: usage records read it from the client's body, so
  // dropping it here made the reported tier and the tier actually served differ.
  const serviceTier = resolveOpenAIServiceTier(body.service_tier, credentials);
  if (serviceTier) result.service_tier = serviceTier;

  return result;
}

/** OpenAI messages as tool turns: `assistant.tool_calls` and `role:"tool"` results. */
const OPENAI_TOOL_TURNS = {
  callIds: (msg: JsonRecord) =>
    msg.role === "assistant" && Array.isArray(msg.tool_calls)
      ? (msg.tool_calls as { id?: unknown }[]).map((tc) => tc.id)
      : null,
  isResult: (msg: JsonRecord) => msg.role === "tool",
  resultId: (msg: JsonRecord) => msg.tool_call_id,
};

// OpenAI service_tier values. Anthropic's "standard_only" maps to "default"; "fast" is the alias
// the Codex path already takes for "priority".
const OPENAI_SERVICE_TIERS = new Set(["auto", "default", "flex", "priority", "scale"]);
const CLAUDE_TO_OPENAI_SERVICE_TIER = new Map([
  ["standard_only", "default"],
  ["fast", "priority"],
]);
// Only targets known to take a top-level service_tier get it; strict OpenAI-compatible gateways
// refuse unknown fields with a 400.
const SERVICE_TIER_PROVIDERS = new Set(["openai", "codex"]);

/** The client's service_tier to keep across the Claude -> OpenAI step, or undefined to drop it. */
function resolveOpenAIServiceTier(tier: unknown, credentials: unknown): string | undefined {
  if (typeof tier !== "string" || tier.length > 64) return undefined;
  const provider =
    credentials !== null && typeof credentials === "object" && !Array.isArray(credentials)
      ? (credentials as JsonRecord)._provider
      : undefined;
  if (typeof provider !== "string" || !SERVICE_TIER_PROVIDERS.has(provider)) return undefined;
  const normalized = tier.trim().toLowerCase();
  const mapped = CLAUDE_TO_OPENAI_SERVICE_TIER.get(normalized) ?? normalized;
  return OPENAI_SERVICE_TIERS.has(mapped) ? mapped : undefined;
}

// A block type for the notice below: only the type is echoed, cut down to [a-z0-9_-] and 64
// characters, never the block's data, so a crafted `type` cannot put instructions in the prompt.
function sanitizeBlockType(type: string): string {
  return type
    .slice(0, 256)
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 64);
}

/** One line per left-out block type, for a turn that holds nothing else. */
function omittedBlocksNotice(types: string[]): string {
  const safe = new Set(types.map((type) => sanitizeBlockType(type) || "unsupported"));
  return [...safe].map((type) => `[${type} block omitted: not supported on this route]`).join("\n");
}

/**
 * One plain text part becomes a string. With `keepMarked`, a part that carries a cache_control
 * marker stays an array, or the breakpoint would be lost.
 */
function textOrParts(parts: JsonRecord[], keepMarked: boolean): string | JsonRecord[] {
  const single = parts.length === 1 && parts[0].type === "text";
  return single && !(keepMarked && parts[0].cache_control !== undefined)
    ? (parts[0].text as string)
    : parts;
}

// Convert single Claude message - returns single message or array of messages
function convertClaudeMessage(
  msg,
  preserveCacheControl = false,
  keepThinkingSignature = false,
  kiroTarget = false,
  keepMarkedParts = false
) {
  // Preserve system role for mid-conversation system turns.
  // Previously any role that wasn't "user" or "tool" was mapped to "assistant",
  // which misattributed system messages as assistant output.
  const role =
    msg.role === "user" || msg.role === "tool"
      ? "user"
      : msg.role === "system"
        ? "system"
        : "assistant";

  // Simple string content
  if (typeof msg.content === "string") {
    return { role, content: msg.content };
  }

  // Array content
  if (Array.isArray(msg.content)) {
    const read = readClaudeContent(msg.content, {
      preserveCacheControl,
      keepThinkingSignature,
      documentsAsText: kiroTarget,
    });
    const parts: JsonRecord[] = read.parts.map((part) =>
      part.type === "image" ? { type: "image_url", image_url: { url: part.url } } : part
    );
    const toolCalls = read.toolCalls.map((tc) => ({
      id: tc.id,
      type: "function",
      function: { name: tc.name, arguments: tc.arguments },
    }));
    const toolResults = read.toolResults.map((tr) => ({
      role: "tool",
      tool_call_id: tr.toolUseId,
      // The OpenAI tool role has no is_error field (strict upstreams refuse unknown message
      // fields), so a failure stays visible as a first line. The Kiro step turns that line back
      // into status "error" (splitToolErrorMarker).
      content: tr.isError
        ? tr.content
          ? `[tool_error: true]\n${tr.content}`
          : "[tool_error: true]"
        : tr.content,
    }));
    const { reasoningContent, reasoningSignature, reasoningRedacted } = read;

    // If has tool results, return array of tool messages
    if (toolResults.length > 0) {
      if (parts.length > 0) {
        return [...toolResults, { role: "user", content: textOrParts(parts, keepMarkedParts) }];
      }
      return toolResults;
    }

    // If has tool calls, return assistant message with tool_calls
    if (toolCalls.length > 0) {
      const result: JsonRecord = { role: "assistant" };
      if (parts.length > 0) {
        result.content = textOrParts(parts, keepMarkedParts);
      }
      result.tool_calls = toolCalls;
      if (reasoningContent !== null) {
        result.reasoning_content = reasoningContent;
        if (reasoningSignature) result.reasoning_signature = reasoningSignature;
        if (reasoningRedacted) result.reasoning_redacted = reasoningRedacted;
      }
      return result;
    }

    // Return content
    if (parts.length > 0) {
      const result: JsonRecord = {
        role,
        content: textOrParts(parts, keepMarkedParts),
      };
      if (reasoningContent !== null && role === "assistant") {
        result.reasoning_content = reasoningContent;
        if (reasoningSignature) result.reasoning_signature = reasoningSignature;
        if (reasoningRedacted) result.reasoning_redacted = reasoningRedacted;
      }
      return result;
    }

    // Empty content array
    if (msg.content.length === 0) {
      const result: JsonRecord = { role, content: "" };
      if (reasoningContent !== null && role === "assistant") {
        result.reasoning_content = reasoningContent;
      }
      return result;
    }

    if (reasoningContent !== null && role === "assistant") {
      return {
        role,
        content: "",
        reasoning_content: reasoningContent,
        ...(reasoningSignature ? { reasoning_signature: reasoningSignature } : {}),
        ...(reasoningRedacted ? { reasoning_redacted: reasoningRedacted } : {}),
      };
    }

    // Only blocks without an OpenAI form (container_upload, newer types): the turn stays with a
    // notice instead of vanishing, which could also leave the upstream `messages: []`.
    if (read.omittedTypes.length > 0) {
      return { role, content: omittedBlocksNotice(read.omittedTypes) };
    }
  }

  return null;
}

// Convert tool choice
function convertToolChoice(choice, hasServerWebSearch = false) {
  if (!choice) return "auto";
  if (typeof choice === "string") return choice;

  switch (choice.type) {
    case "auto":
      return "auto";
    case "none":
      return "none";
    case TOOL_CHOICE_ANY:
      return "required";
    case "tool":
      if (hasServerWebSearch && choice.name === "web_search") {
        return { type: "web_search" };
      }
      return { type: "function", function: { name: choice.name } };
    default:
      return "auto";
  }
}

// Register
register(FORMATS.CLAUDE, FORMATS.OPENAI, claudeToOpenAIRequest, null);
