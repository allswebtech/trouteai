/**
 * chatCore upstream body preparation (chatCore god-file decomposition,
 * First internal sub-slice of executeProviderRequest).
 *
 * Extracted from handleChatCore's execute() closure: prepares the body actually sent upstream for a
 * given target model. Pins the model id, applies the configured payload rules, truncates the tool
 * list to the provider's effective limit and injects an OpenAI `prompt_cache_key` for
 * caching-capable providers. Pure with respect to handler
 * state (returns a fresh body, only logs as a side effect); behaviour is byte-identical to the
 * previous inline block. Split into small private steps so each stays under the complexity cap.
 */

import {
  applyConfiguredPayloadRules,
  resolvePayloadRuleProtocols,
} from "../../services/payloadRules.ts";
import { getEffectiveToolLimit, getKnownToolLimit } from "../../services/toolLimitDetector.ts";
import {
  providerSupportsCaching,
  resolveConnectionCacheOverride,
  type ConnectionCacheOverride,
} from "../../utils/cacheControlPolicy.ts";
import { FORMATS } from "../../translator/formats.ts";
import { sanitizeRequestForResolvedTarget } from "../../services/targetRequestSanitizer.ts";

type LoggerLike = { debug?: (...args: unknown[]) => void } | null | undefined;
type Body = Record<string, unknown>;
type CredentialsLike =
  | {
      apiKey?: unknown;
      accessToken?: unknown;
      providerSpecificData?: Record<string, unknown> | null;
    }
  | null
  | undefined;

function buildAppliedRulesSummary(
  applied: Array<{ type: string; path: string; value?: unknown }>
): string {
  return applied
    .map((rule) => {
      if (rule.type === "filter") return `${rule.type}:${rule.path}`;
      const serializedValue = JSON.stringify(rule.value);
      const safeValue =
        typeof serializedValue === "string" && serializedValue.length > 80
          ? `${serializedValue.slice(0, 77)}...`
          : serializedValue;
      return `${rule.type}:${rule.path}=${safeValue}`;
    })
    .join(", ");
}

// The declared name of a tool across the wire formats we send upstream:
// OpenAI function tools nest it under `function.name`, Claude tools carry a
// top-level `name`.
function toolName(tool: unknown): string | null {
  if (!tool || typeof tool !== "object") return null;
  const rec = tool as Record<string, unknown>;
  if (typeof rec.name === "string" && rec.name.length > 0) return rec.name;
  const fn = rec.function;
  if (fn && typeof fn === "object" && typeof (fn as Record<string, unknown>).name === "string") {
    const n = (fn as Record<string, unknown>).name as string;
    if (n.length > 0) return n;
  }
  return null;
}

// Tool names the request cannot lose when the list is truncated: the tool a forced
// `tool_choice` names, and every tool the conversation has already called (dropping
// either breaks the turn — the upstream rejects an unknown forced tool, and a prior
// tool_use/tool_call left without its definition confuses the model). Format-agnostic:
// reads OpenAI (`tool_choice.function.name`, `message.tool_calls[].function.name`) and
// Claude (`tool_choice.name`, assistant `content[].type === "tool_use"`).
function collectRequiredToolNames(body: Body): Set<string> {
  const required = new Set<string>();

  const choice = body.tool_choice;
  if (choice && typeof choice === "object") {
    const n = toolName(choice);
    if (n) required.add(n);
  }

  const messages = body.messages;
  if (Array.isArray(messages)) {
    for (const message of messages) {
      if (!message || typeof message !== "object") continue;
      const m = message as Record<string, unknown>;
      if (Array.isArray(m.tool_calls)) {
        for (const call of m.tool_calls) {
          const n = toolName(call);
          if (n) required.add(n);
        }
      }
      if (Array.isArray(m.content)) {
        for (const block of m.content) {
          if (block && typeof block === "object") {
            const b = block as Record<string, unknown>;
            if (b.type === "tool_use" && typeof b.name === "string" && b.name.length > 0) {
              required.add(b.name);
            }
          }
        }
      }
    }
  }
  return required;
}

// Keep the first `limit` tools, but never drop a required tool. The kept tools stay in their
// original order (required ones are not moved to the front), so the tools[] prefix does not
// change from turn to turn when a newly called tool becomes required, and the provider's prompt
// cache keeps matching. When nothing is required this is a plain positional `slice(0, limit)`.
function truncateToolsKeepingRequired(tools: unknown[], limit: number, body: Body): unknown[] {
  if (limit <= 0) return [];
  const required = collectRequiredToolNames(body);
  if (required.size === 0) return tools.slice(0, limit);

  const isRequired = (tool: unknown) => {
    const name = toolName(tool);
    return name !== null && required.has(name);
  };
  let requiredRoom = Math.min(limit, tools.filter(isRequired).length);
  let room = limit - requiredRoom;
  return tools.filter((tool) => (isRequired(tool) ? requiredRoom-- > 0 : room-- > 0));
}

function truncateToolList(
  bodyToSend: Body,
  provider: string | null | undefined,
  bypassDefaultToolLimit: boolean,
  targetFormat?: string | null,
  log?: LoggerLike
): Body {
  if (!Array.isArray(bodyToSend.tools)) return bodyToSend;

  const knownLimit = getKnownToolLimit(provider);
  if (knownLimit !== null) {
    if (bodyToSend.tools.length > knownLimit) {
      const originalCount = bodyToSend.tools.length;
      const truncatedTools = truncateToolsKeepingRequired(bodyToSend.tools, knownLimit, bodyToSend);
      bodyToSend = { ...bodyToSend, tools: truncatedTools };
      log?.debug?.(
        "TOOL_LIMIT",
        `Truncated ${originalCount} tools to ${knownLimit} for ${provider}`
      );
    }
    return bodyToSend;
  }

  if (bypassDefaultToolLimit === true) return bodyToSend;
  // The Anthropic Messages API has no tool-count limit. The generic default cap is meant for
  // OpenAI-style providers and dropped Claude Code built-ins (Read, Write, Skill, ...) behind a
  // large MCP catalog. A documented or learned limit (above) still applies.
  if (targetFormat === FORMATS.CLAUDE) return bodyToSend;

  const effectiveToolLimit = getEffectiveToolLimit(provider);
  if (bodyToSend.tools.length > effectiveToolLimit) {
    const originalCount = bodyToSend.tools.length;
    const truncatedTools = truncateToolsKeepingRequired(
      bodyToSend.tools,
      effectiveToolLimit,
      bodyToSend
    );
    bodyToSend = { ...bodyToSend, tools: truncatedTools };
    log?.debug?.(
      "TOOL_LIMIT",
      `Truncated ${originalCount} tools to ${effectiveToolLimit} for ${provider}`
    );
  }
  return bodyToSend;
}

/**
 * OpenAI's own Chat Completions API documents only `reasoning_effort` and answers 400
 * "Unknown parameter: 'reasoning'" for the `reasoning` object other clients send. Keep the effort
 * on the supported field (`reasoning_effort` first, then `reasoning.effort`, the order the effort
 * readers use) and drop the object. Compatible providers that accept the object, and Responses
 * targets, are left alone. Returns a new body only when something changes.
 */
function foldReasoningForOpenAIChat(
  body: Body,
  provider: string | null | undefined,
  targetFormat: string
): Body {
  if (provider !== "openai" || targetFormat !== FORMATS.OPENAI) return body;
  if (!Object.hasOwn(body, "reasoning")) return body;
  const next: Body = { ...body };
  const reasoning = next.reasoning;
  const effort =
    next.reasoning_effort ??
    (reasoning && typeof reasoning === "object" && !Array.isArray(reasoning)
      ? (reasoning as Body).effort
      : undefined);
  if (typeof effort === "string" && effort.length > 0) next.reasoning_effort = effort;
  delete next.reasoning;
  return next;
}

// Test-only: exercise tool-list truncation without the full async body pipeline.
export const __test = {
  truncateToolList,
  collectRequiredToolNames,
  toolName,
  foldReasoningForOpenAIChat,
  responsesBodyPrefixMessages,
};

// A Responses body carries its stable prefix in `instructions` plus the leading system/developer
// input items; put them in the message shape the prefix analyzer reads.
function responsesBodyPrefixMessages(body: Body): Array<{ role: string; content: string }> {
  const messages: Array<{ role: string; content: string }> = [];
  if (typeof body.instructions === "string" && body.instructions.length > 0) {
    messages.push({ role: "system", content: body.instructions });
  }
  if (!Array.isArray(body.input)) return messages;
  for (const item of body.input) {
    const record = item && typeof item === "object" ? (item as Body) : null;
    if (record?.role !== "system" && record?.role !== "developer") break;
    messages.push({
      role: "system",
      content:
        typeof record.content === "string" ? record.content : JSON.stringify(record.content ?? ""),
    });
  }
  return messages;
}

// Inject prompt_cache_key only for providers that support it.
async function injectPromptCacheKey(
  bodyToSend: Body,
  provider: string | null | undefined,
  targetFormat: string,
  connectionCacheOverride: ConnectionCacheOverride | null
): Promise<Body> {
  const isChat = targetFormat === FORMATS.OPENAI && Array.isArray(bodyToSend.messages);
  // Mistral's Responses API takes the same key; other Responses targets are not known to.
  const isResponses = targetFormat === FORMATS.OPENAI_RESPONSES && provider === "mistral";
  if (
    (isChat || isResponses) &&
    providerSupportsCaching(provider, undefined, connectionCacheOverride) &&
    !bodyToSend.prompt_cache_key &&
    !["nvidia", "codex", "xai"].includes(provider)
  ) {
    const { generatePromptCacheKey } = await import("@/lib/promptCache");
    const cacheKey = generatePromptCacheKey(
      isChat ? (bodyToSend.messages as never) : responsesBodyPrefixMessages(bodyToSend)
    );
    if (cacheKey) {
      bodyToSend = { ...bodyToSend, prompt_cache_key: cacheKey };
    }
  }
  return bodyToSend;
}

export async function prepareUpstreamBody(opts: {
  translatedBody: Body;
  modelToCall: string;
  provider: string | null | undefined;
  targetFormat: string;
  credentials: CredentialsLike;
  bypassDefaultToolLimit?: boolean;
  log?: LoggerLike;
}): Promise<Body> {
  const {
    translatedBody,
    modelToCall,
    provider,
    targetFormat,
    credentials,
    bypassDefaultToolLimit = false,
    log,
  } = opts;

  let bodyToSend: Body =
    translatedBody.model === modelToCall
      ? translatedBody
      : { ...translatedBody, model: modelToCall };
  const payloadRuleModel =
    typeof bodyToSend.model === "string" && bodyToSend.model.length > 0
      ? bodyToSend.model
      : modelToCall;
  const payloadRuleProtocols = resolvePayloadRuleProtocols({ provider, targetFormat });
  const payloadRuleResult = await applyConfiguredPayloadRules(
    bodyToSend,
    payloadRuleModel,
    payloadRuleProtocols
  );
  bodyToSend = payloadRuleResult.payload;

  if (payloadRuleResult.applied.length > 0) {
    log?.debug?.(
      "PAYLOAD_RULES",
      `Applied ${payloadRuleResult.applied.length} rule(s) for ${payloadRuleModel} (${payloadRuleProtocols.join(", ")}): ${buildAppliedRulesSummary(payloadRuleResult.applied)}`
    );
  }

  bodyToSend = sanitizeRequestForResolvedTarget(bodyToSend, {
    provider,
    model: payloadRuleModel,
    log,
  });
  // After the sanitizers, which read `reasoning.effort`, and after payload rules can add it.
  bodyToSend = foldReasoningForOpenAIChat(bodyToSend, provider, targetFormat);
  bodyToSend = truncateToolList(
    bodyToSend,
    provider,
    bypassDefaultToolLimit ?? false,
    targetFormat,
    log
  );
  const connectionCacheOverride = resolveConnectionCacheOverride(credentials?.providerSpecificData);
  bodyToSend = await injectPromptCacheKey(
    bodyToSend,
    provider,
    targetFormat,
    connectionCacheOverride
  );

  return bodyToSend;
}
