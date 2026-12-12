/**
 * chatCore pure Claude → Claude passthrough request body (chatCore god-file decomposition, slice 2).
 *
 * Extracted byte-identically from handleChatCore's translation step (the `isClaudePassthrough`
 * branch). Forwards the client's Messages API body as-is without an OpenAI round-trip — the
 * Claude→OpenAI→Claude double translation was lossy and corrupted payloads at high context
 * (150+ msgs, 100+ tools). Claude Code sends well-formed Messages API payloads, so they are
 * trusted regardless of combo strategy or cache_control settings; only the Anthropic-specific
 * hygiene below is applied. Returns the body to dispatch. The reasoning-rule directive helper
 * (src/lib/reasoningRouting) is injected by the handler so this engine leaf takes no new
 * open-sse → src import edge.
 */

import { detachClaudeCodeRewriteTargets } from "../../executors/claudeOauthBodyIsolation.ts";
import {
  acceptsInlineToolAdditions,
  hoistDeferredToolsForTarget,
} from "../../translator/helpers/claudeDeferredTools.ts";
import {
  disableManualThinkingWithoutFinalBlock,
  dropIncompatibleClaudeThinking,
  ensurePassthroughCacheBreakpoints,
  splitMisplacedToolResults,
  type ClaudeRequestBody,
} from "../../translator/helpers/claudeHelper.ts";
import { FORMATS } from "../../translator/formats.ts";
import type { ConnectionCacheOverride } from "../../utils/cacheControlPolicy.ts";
import { sanitizeAnthropicPassthroughHistory } from "./anthropicPassthroughHistory.ts";
import { normalizeAdvisorToolModels } from "./claudeAdvisorTool.ts";
import { dropBillingLine, shouldDropBillingLine } from "./claudeBillingLine.ts";
import { extractSystemRoleMessages, keepsMidConversationSystem } from "./claudeSystemRole.ts";
import type { ClaudeMessage } from "./claudeMessageTypes.ts";
import { stripOutputConfigFormatForCompat } from "./outputConfigFormatStrip.ts";
import {
  isClaudeCodeClientRequest,
  stripClaudeRejectedTopLevelFields,
} from "./passthroughHelpers.ts";

type LoggerLike = { debug?: (...args: unknown[]) => void } | null | undefined;

type ClaudePassthroughBodyInput = {
  body: Record<string, unknown>;
  provider: string;
  clientHeaders: Headers | Record<string, unknown> | null | undefined;
  /** The client's user agent as the handler resolved it (Claude Code is told apart by it). */
  userAgent?: string | null;
  isClaudeCodeSemanticPassthrough: boolean;
  effectiveModel: string;
  targetFormat: string;
  preserveCacheControl: boolean;
  connectionCacheOverride?: ConnectionCacheOverride | null;
  normalizeClaudeUpstreamMessages: (
    payload: Record<string, unknown>,
    options?: { preserveToolResultBlocks?: boolean }
  ) => void;
  applyReasoningRuleDirective: (bodyInput: unknown, targetFormat?: "claude") => unknown;
  log?: LoggerLike;
};

/**
 * Anthropic-native upstreams only (the subscription, the API key, anthropic-compatible-*):
 * third-party Claude-shape providers have their own (or no) caching semantics. A connection's
 * cache override is the operator's opt-out.
 */
function acceptsInjectedCacheBreakpoints(
  provider: string,
  connectionCacheOverride: ConnectionCacheOverride | null | undefined
): boolean {
  if (
    provider !== "claude" &&
    provider !== "anthropic" &&
    !provider.startsWith("anthropic-compatible-")
  ) {
    return false;
  }
  return (
    connectionCacheOverride?.supportsPromptCaching !== false &&
    connectionCacheOverride?.cacheControlPassthrough !== "strip"
  );
}

export function buildClaudePassthroughBody({
  body,
  provider,
  clientHeaders,
  userAgent,
  isClaudeCodeSemanticPassthrough,
  effectiveModel,
  targetFormat,
  preserveCacheControl,
  connectionCacheOverride,
  normalizeClaudeUpstreamMessages,
  applyReasoningRuleDirective,
  log,
}: ClaudePassthroughBodyInput): Record<string, unknown> {
  // applyReasoningRuleDirective returns unknown; the hoist helper requires a record.
  const claudePassthroughBody = applyReasoningRuleDirective({ ...body }, "claude");
  const translatedBody = hoistDeferredToolsForTarget(
    claudePassthroughBody !== null &&
      typeof claudePassthroughBody === "object" &&
      !Array.isArray(claudePassthroughBody)
      ? (claudePassthroughBody as Record<string, unknown>)
      : { ...(body as Record<string, unknown>) },
    provider
  );
  translatedBody._disableToolPrefix = true;
  // A combo replays the caller's body on its next step, and the rewrites below (system-role
  // hoisting re-anchors cache_control onto a preceding block) write into blocks: copy them first.
  detachClaudeCodeRewriteTargets(translatedBody);
  dropIncompatibleClaudeThinking(translatedBody, provider, effectiveModel);

  // A Claude Code client's own per-turn billing line breaks a non-Anthropic host's
  // prompt-cache prefix and means nothing to it.
  if (shouldDropBillingLine(provider, effectiveModel)) {
    dropBillingLine(translatedBody);
  }

  const isFirstPartyAnthropic = provider === "claude" || provider === "anthropic";
  // Sanitize historical thinking-block signatures for first-party Anthropic (OAuth + API key).
  // Only Anthropic's first-party API validates these signatures (token-bound); third-party
  // Claude-shape providers do not. See redactPassthroughThinkingSignatures +.
  if (isFirstPartyAnthropic) {
    // Also drops foreign server_tool_use ids (z.ai `call_…`) that fail ^srvtoolu_.
    translatedBody.messages = sanitizeAnthropicPassthroughHistory(
      translatedBody.messages
    ) as typeof translatedBody.messages;
    // Manual `enabled` thinking needs a thinking block on the final tool_use turn; with none
    // left (unsigned ones were dropped) turn thinking off instead of injecting a placeholder.
    disableManualThinkingWithoutFinalBlock(translatedBody as ClaudeRequestBody);

    stripClaudeRejectedTopLevelFields(translatedBody, clientHeaders);
  }
  if (provider === "claude" || provider === "anthropic") {
    // Claude Code names the advisor tool's model with the TRouteAI alias (claude-opus-5.5).
    normalizeAdvisorToolModels(translatedBody);
  }

  // Older models reject role:"system" messages inside messages[], and lifting them on a model
  // that takes them breaks the prompt-cache prefix. On Anthropic's own API (the subscription and
  // the API key) a model that takes them keeps each valid system turn where the client put it;
  // an invalid one (before the first user turn, say) is lifted.
  if (isClaudeCodeSemanticPassthrough) {
    extractSystemRoleMessages(translatedBody, {
      keepMidConversation: keepsMidConversationSystem(provider, effectiveModel),
    });
    if (Array.isArray(translatedBody.messages)) {
      translatedBody.messages = splitMisplacedToolResults(
        translatedBody.messages as ClaudeMessage[]
      ) as typeof translatedBody.messages;
    }
    // Claude Code manages its own cache markers: they reach the service as the client set them.
  } else {
    // Same guard as the CC-bridge path: only preserve tool_result blocks
    // for Anthropic-native targets. This branch only runs
    // under isClaudePassthrough (sourceFormat === targetFormat === CLAUDE,
    // defined in handleChatCore), so targetFormat === FORMATS.CLAUDE always holds
    // here — the guard is a no-op on this call site, kept for symmetry with the
    // CC-bridge one rather than a change to code the issue said not to touch.
    normalizeClaudeUpstreamMessages(translatedBody, {
      preserveToolResultBlocks: targetFormat === FORMATS.CLAUDE,
    });
    // Marker-less Anthropic clients (e.g. Cursor) ship zero cache
    // breakpoints through pure passthrough, re-billing the full prefix
    // every turn (678M uncached prompt tokens/week observed). Inject the
    // standard breakpoints ONLY when the body carries none anywhere —
    // a client that manages its own markers stays byte-untouched. Claude Code manages its own
    // markers: a request of it without any (a one-shot helper call, or prompt caching turned
    // off) is left as sent.
    if (
      acceptsInjectedCacheBreakpoints(provider, connectionCacheOverride) &&
      !isClaudeCodeClientRequest(clientHeaders, userAgent)
    ) {
      ensurePassthroughCacheBreakpoints(translatedBody as ClaudeRequestBody, provider);
    }
  }

  log?.debug?.("FORMAT", `claude passthrough (preserveCache=${preserveCacheControl})`);

  // Migrate deprecated top-level `output_format` → `output_config.format`.
  // Anthropic returns a 400 on the legacy field; some clients (e.g. ForgeCode)
  // still emit it. Preserves an existing output_config.format if present.
  if (translatedBody.output_format !== undefined) {
    // Copy-on-write: output_config may be the caller's shared object (shallow
    // body copy per combo leg); writing format into it leaks to the other legs.
    const oc =
      translatedBody.output_config && typeof translatedBody.output_config === "object"
        ? { ...(translatedBody.output_config as Record<string, unknown>) }
        : {};
    if (oc.format === undefined) oc.format = translatedBody.output_format;
    translatedBody.output_config = oc;
    delete translatedBody.output_format;
  }

  // Strip output_config.format for non-Anthropic Claude-compatible providers
  // (first-party `claude` OAuth and `anthropic` API-key keep it).
  // Third-party Claude endpoints (MiniMax, DeepSeek via aggregators) reject this field
  // with 400 errors since they don't support Anthropic's structured output / json_schema.
  stripOutputConfigFormatForCompat(translatedBody, provider);
  return translatedBody;
}
