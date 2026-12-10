import { FORMATS } from "./formats.ts";
import {
  ensureToolCallIds,
  fixMissingToolResponses,
  repairDisplacedToolResults,
  stripOrphanedToolResults,
} from "./helpers/toolCallHelper.ts";
import {
  NON_ANTHROPIC_THINKING_PLACEHOLDER,
  prepareClaudeRequest,
} from "./helpers/claudeHelper.ts";
import { filterToOpenAIFormat, limitOpenAICacheBreakpoints } from "./helpers/openaiHelper.ts";
import {
  providerAcceptsPromptCacheBreakpoint,
  providerHonorsOpenAIFormatCacheControl,
  resolveConnectionCacheOverride,
} from "../utils/cacheControlPolicy.ts";
import { requiresAuthenticReasoningContent } from "../utils/reasoningContentInjector.ts";
import {
  coerceToolSchemas,
  injectEmptyReasoningContentForToolCalls,
  injectOptionalEnumOmissionForTools,
  sanitizeToolDescriptions,
} from "./helpers/schemaCoercion.ts";
import { getRequestTranslator, getResponseTranslator } from "./registry.ts";
import { bootstrapTranslatorRegistry } from "./bootstrap.ts";
import { hasThinkingConfig, normalizeThinkingConfig } from "../services/provider.ts";
import { INTERRUPTED_TOOL_RESULT } from "./helpers/toolResultOrder.ts";
import { hoistSystemDirectiveEffort } from "./helpers/claudeRequestParts.ts";
import { applyThinkingBudget } from "../services/thinkingBudget.ts";
import { applyReasoningRuleDirective } from "@/lib/reasoningRouting/policy";
import { getResolvedModelCapabilities, supportsReasoning } from "../services/modelCapabilities.ts";
import { normalizeRoles, resolvePreserveDeveloperRole } from "../services/roleNormalizer.ts";
import { demoteMidSystemMessages, hoistLeadingSystemMessage } from "./helpers/strictSystemHoist.ts";
import { acceptsInlineToolAdditions, hoistToolAdditions } from "./helpers/claudeDeferredTools.ts";
import {
  buildToolCallCacheKey,
  createAssistantMessageCacheKeyer,
  lookupReasoning,
  recordReplay,
  requiresReasoningReplay,
} from "../services/reasoningCache.ts";
import { isInternalReasoningPlaceholder } from "../utils/reasoningPlaceholder.ts";
import { ownMessages } from "./helpers/callerMessages.ts";
import { normalizeResponsesReasoningEffort } from "./request/openai-responses/helpers.ts";
import { newResponseId } from "../utils/responseId.ts";
import { kiroClaudeDirectEnabled } from "../config/kiroClaudeDirect.ts";
import { isKiroAnthropicAnswer } from "./response/kiro-to-claude.ts";
import { scopeGeminiThoughtSignatureNamespace } from "../services/geminiThoughtSignatureStore.ts";

bootstrapTranslatorRegistry();
export { register } from "./registry.ts";

/**
 * A direct translator is used when one is registered for the pair. Claude -> Kiro has a switch:
 * TROUTEAI_KIRO_CLAUDE_DIRECT=0 sends Claude requests through the OpenAI format as before.
 */
function useDirectTranslator(sourceFormat: string, targetFormat: string): boolean {
  if (sourceFormat === FORMATS.CLAUDE && targetFormat === FORMATS.KIRO) {
    return kiroClaudeDirectEnabled();
  }
  return true;
}

function normalizeResponsesInputItem(item) {
  if (typeof item === "string") {
    return {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: item }],
    };
  }

  if (!item || typeof item !== "object") return item;

  if (item.type || item.role) {
    return item.type ? item : { type: "message", ...item };
  }

  if (typeof item.text === "string") {
    return {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: item.text }],
    };
  }

  return item;
}

// Promote a stray top-level Chat-Completions-shaped `reasoning_effort` into the
// Responses-shaped `reasoning:{effort}` object, in place, removing the top-level key.
// No-op when `reasoning` is already present (an explicit Responses-shaped value always
// wins) or when `reasoning_effort` is absent.
//
// This exists for the SAME-FORMAT lane (source === target === OPENAI_RESPONSES), where
// translateRequest's hub-and-spoke translation block is skipped entirely: a
// caller that lands a top-level `reasoning_effort` there — e.g. applyNoThinkingAlias
// on the OpenAI path, which runs upstream of model-format resolution and cannot know
// yet whether the target lane is Responses-native — would otherwise reach the upstream
// with BOTH an unrecognized top-level field AND no `reasoning.effort`, so suppression
// silently does not take effect. The cross-format path (openai -> openai-responses)
// already performs the equivalent promotion in toResponses.ts; this covers the lane
// that promotion never runs on.
function promoteStrayReasoningEffort(body) {
  if (!body || typeof body !== "object") return body;
  if (body.reasoning !== undefined) return body;
  if (body.reasoning_effort === undefined) return body;

  // With the model, so "max" stays "max" for a model that takes it (GPT-5.6 on Codex).
  const effort = normalizeResponsesReasoningEffort(body.reasoning_effort, body.model);
  if (effort) {
    body.reasoning = { effort };
  }
  delete body.reasoning_effort;
  return body;
}

function normalizeOpenAIResponsesRequest(body) {
  if (!body || typeof body !== "object") return body;

  const normalized = promoteStrayReasoningEffort({ ...body });

  if (typeof normalized.input === "string") {
    normalized.input = [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: normalized.input }],
      },
    ];
    return normalized;
  }

  if (Array.isArray(normalized.input)) {
    normalized.input = normalized.input.map(normalizeResponsesInputItem);
    return normalized;
  }

  if (normalized.input && typeof normalized.input === "object") {
    normalized.input = [normalizeResponsesInputItem(normalized.input)];
    return normalized;
  }

  return normalized;
}

function hasNonEmptyReasoningContent(message: Record<string, unknown>): boolean {
  return typeof message.reasoning_content === "string" && message.reasoning_content.length > 0;
}

/**
 * Targets that want reasoning back on plain assistant turns too (not only on tool-call turns).
 * chatCore's plain-turn reasoning write uses the same rule (canReadBackPlainTurnReasoning).
 */
export function isReasoningOnlyReplayTarget(provider: unknown, model: unknown): boolean {
  const normalizedProvider = String(provider ?? "")
    .trim()
    .toLowerCase();
  const normalizedModel = String(model ?? "")
    .trim()
    .toLowerCase();
  // DeepSeek V4 and Xiaomi MiMo both enforce "pass reasoning_content back on
  // subsequent turns" even on PLAIN (non-tool-call) assistant turns. Without
  // replaying on those turns the upstream 400s with "Param Incorrect: The
  // reasoning_content in the thinking mode must be passed back to the API."
  return (
    normalizedProvider === "deepseek" ||
    /(^|\/)deepseek/i.test(normalizedModel) ||
    normalizedProvider === "xiaomi-mimo" ||
    /(^|\/)mimo/i.test(normalizedModel) ||
    requiresAuthenticReasoningContent(normalizedProvider, normalizedModel)
  );
}

type OpenAIReplayContext = {
  canReplayReasoningOnly: boolean;
  requiresAuthenticReasoning: boolean;
  reasoningCacheScope?: string | null;
  /** Key of a plain assistant turn, by its index (one keyer per pass, see below). */
  plainTurnKey: (messageIndex: number) => string;
};

/**
 * Will the replay pass look this plain assistant turn up in the cache? The same reading as
 * replayOpenAIReasoningMessage, without changing the turn: not for a tool-call turn, a Claude-format
 * turn with tool_use blocks or a `partial` prefix, and not when the turn carries real reasoning
 * (`reasoning_content`, or `reasoning` under its other name; an echoed placeholder is not).
 */
function plainTurnNeedsLookup(msg: Record<string, unknown> | null | undefined): boolean {
  if (!msg || msg.role !== "assistant" || msg.partial === true || hasOpenAIToolCalls(msg)) {
    return false;
  }
  if (Array.isArray(msg.content) && msg.content.some((b) => b?.type === "tool_use")) return false;
  const own = msg.reasoning_content;
  if (typeof own === "string" && own.length > 0 && !isInternalReasoningPlaceholder(own)) {
    return false;
  }
  const alias = msg.reasoning;
  return !(
    typeof alias === "string" &&
    alias.trim().length > 0 &&
    !isInternalReasoningPlaceholder(alias)
  );
}

/**
 * The keys of the plain assistant turns of `messages` that the replay pass will look up, taken
 * before the pass changes any turn: a key is a digest of the transcript up to its turn, which the
 * write side builds from the turns as the client sent them. Without a scope there are none, and
 * nothing is hashed when every plain turn already carries its reasoning (the transcript digest
 * costs time in proportion to the conversation).
 */
function plainTurnKeys(
  messages: Array<Record<string, unknown>>,
  scope: string | null | undefined,
  needed: boolean
): (messageIndex: number) => string {
  if (!needed || typeof scope !== "string" || !scope.trim()) return () => "";
  let keyFor: ((messageIndex: number) => string) | null = null;
  const keys = new Map<number, string>();
  messages.forEach((msg, index) => {
    if (!plainTurnNeedsLookup(msg)) return;
    keyFor ??= createAssistantMessageCacheKeyer(scope, messages);
    keys.set(index, keyFor(index));
  });
  return (messageIndex) => keys.get(messageIndex) ?? "";
}

/** For tests only: the plain-turn keys the replay pass would look up. */
export const __replayTest = { plainTurnKeys };

function hasOpenAIToolCalls(msg: Record<string, unknown>): boolean {
  return Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
}

/**
 * Reasoning replay for one OpenAI-format assistant turn of a reasoning model: the client's own
 * reasoning when it sent some, else the cached reasoning of that turn, else (where the upstream
 * needs the field) the placeholder. Edits the translator's own copy of the message.
 */
function replayOpenAIReasoningMessage(
  msg: Record<string, unknown>,
  messageIndex: number,
  ctx: OpenAIReplayContext
): void {
  // Moonshot `partial` messages are output prefixes, not completed prior
  // assistant turns. Never attach replayed or placeholder reasoning to them.
  if (msg.partial === true) {
    if (msg.reasoning_content === "") delete msg.reasoning_content;
    return;
  }

  // The placeholder a client echoes back is our own scaffolding, not reasoning: look again.
  // Dropped first, so a real `reasoning` text beside an echoed placeholder still wins.
  if (isInternalReasoningPlaceholder(msg.reasoning_content)) delete msg.reasoning_content;
  // `reasoning` is another name for `reasoning_content` on several upstreams (GLM, Kimi), and a
  // turn that carries both is refused with 400 "duplicate field reasoning_content". The text
  // goes in `reasoning_content` alone.
  const reasoningIsPlaceholder = isInternalReasoningPlaceholder(msg.reasoning);
  if (
    !hasNonEmptyReasoningContent(msg) &&
    !reasoningIsPlaceholder &&
    typeof msg.reasoning === "string" &&
    msg.reasoning.trim().length > 0
  ) {
    msg.reasoning_content = msg.reasoning;
  }
  if (
    typeof msg.reasoning === "string" &&
    (hasNonEmptyReasoningContent(msg) || reasoningIsPlaceholder)
  ) {
    delete msg.reasoning;
  }

  const hasToolCalls = hasOpenAIToolCalls(msg);
  // For DeepSeek replay targets, a plain (non-tool-call) assistant turn must
  // ALSO carry reasoning_content in thinking mode, or DeepSeek V4+ returns 400:
  // "The reasoning_content in the thinking mode must be passed back to the API."
  // Enter the replay path when the field is MISSING or empty — not only
  // when it is already present (the previous gate only matched messages that
  // already had the field, so stripped-history turns from clients like Cursor
  // were skipped and forwarded without reasoning_content).
  const shouldReplayReasoningOnly =
    !hasToolCalls && ctx.canReplayReasoningOnly && !hasNonEmptyReasoningContent(msg);

  if (!hasToolCalls && !shouldReplayReasoningOnly) {
    // Strip empty reasoning_content on non-tool-call messages we are NOT
    // replaying (e.g. non-DeepSeek targets); an empty string has no meaningful
    // value to send and may confuse some upstreams.
    if (msg.reasoning_content === "") delete msg.reasoning_content;
    return;
  }

  // The client sent the real reasoning: never replace it from the cache.
  if (hasNonEmptyReasoningContent(msg)) return;

  // Inside the request's scope (its API key and session) only: clients reuse ids such as
  // `call_0`, and another caller's reasoning must never come back.
  const firstCall = hasToolCalls ? (msg.tool_calls as Array<{ id?: unknown }>)[0] : null;
  const cacheKey = hasToolCalls
    ? typeof firstCall?.id === "string" && firstCall.id
      ? buildToolCallCacheKey(ctx.reasoningCacheScope, firstCall.id)
      : ""
    : ctx.plainTurnKey(messageIndex);
  if (cacheKey) {
    const cached = lookupReasoning(cacheKey);
    if (cached) {
      msg.reasoning_content = cached;
      recordReplay();
      return;
    }
  }

  // Native Moonshot K3/K2.7 accepts only the real prior reasoning. If it
  // was not supplied and the cache missed, leave it absent so upstream can
  // enforce its contract instead of corrupting history with a placeholder.
  if (ctx.requiresAuthenticReasoning) {
    if (msg.reasoning_content === "") delete msg.reasoning_content;
    return;
  }

  // Cache miss fallback — use a non-empty placeholder.
  // Empty string causes DeepSeek V4+ to reject with 400:
  // "reasoning_content in the thinking mode must be passed back to the API."
  // Note: injectEmptyReasoningContentForToolCalls may have pre-set
  // reasoning_content="" before the cache lookup, so we check for
  // both undefined AND empty string here.
  //
  // Applies to tool-call messages AND to plain (non-tool-call) assistant turns
  // on DeepSeek replay targets. Without the placeholder on plain turns,
  // a multi-turn text conversation whose reasoning_content the client stripped
  // is forwarded to DeepSeek without the field and rejected with 400.
  if (!msg.reasoning_content) msg.reasoning_content = NON_ANTHROPIC_THINKING_PLACEHOLDER;
}

/**
 * What of each pivot message the replay cache keys a plain turn on (role, name, content, tool
 * names and arguments), for the caller's write side: a Responses body has no `messages`.
 */
function snapshotReasoningReplayHistory(
  messages: Array<Record<string, unknown>>
): Array<Record<string, unknown>> {
  return messages.map((message) => {
    const record = message && typeof message === "object" ? message : {};
    const snapshot: Record<string, unknown> = { role: record.role };
    if (record.name !== undefined) snapshot.name = record.name;
    if (record.content !== undefined) snapshot.content = record.content;
    if (Array.isArray(record.tool_calls)) {
      snapshot.tool_calls = record.tool_calls.map((toolCall) => {
        const call = (toolCall ?? {}) as Record<string, unknown>;
        const fn = (call.function ?? {}) as Record<string, unknown>;
        return { type: call.type, function: { name: fn.name, arguments: fn.arguments } };
      });
    }
    return snapshot;
  });
}

/** @param options.normalizeToolCallId - When true, use 9-char tool call ids (e.g. Mistral); when false, leave ids as-is */
/** @param options.preserveDeveloperRole - true: keep developer for OpenAI format; false: map to system; undefined: provider default (resolvePreserveDeveloperRole) */
/** @param options.preserveCacheControl - When true, preserve client-side cache_control markers (for Claude Code, etc.) */
// Translate request: source -> openai -> target
// Client-only assistant "echo" fields that strict OpenAI-compatible upstreams (e.g.
// Mistral) reject with 422 extra_forbidden when sent back as input history. They carry
// no value upstream and are dropped on the OpenAI target path. `audio` is
// deliberately NOT included: OpenAI audio models reference a prior assistant audio
// response by id on multi-turn, so stripping it would break that (Mistral never emits
// audio, so it is never present there).
const OPENAI_INCOMPATIBLE_ECHO_FIELDS = [
  "reasoning_content",
  "reasoning",
  "refusal",
  "annotations",
  "cache_control",
];

export function translateRequest(
  sourceFormat,
  targetFormat,
  model,
  body,
  stream = true,
  credentials = null,
  provider = null,
  reqLogger = null,
  options?: {
    normalizeToolCallId?: boolean;
    preserveDeveloperRole?: boolean;
    preserveCacheControl?: boolean;
    signatureNamespace?: string | null;
    preCompressionBody?: Record<string, unknown> | null;
    /** The owner of the request's replayed reasoning (buildReasoningCacheScope): API key, session. */
    reasoningCacheScope?: string | null;
    /**
     * Gets the OpenAI-format pivot transcript of a request for a Responses target. A
     * Responses body has `input`, not `messages`, so the caller cannot rebuild it, and the cache
     * keys a plain assistant turn on exactly this transcript: the write side digests the same one.
     */
    onReasoningReplayHistory?: (messages: Array<Record<string, unknown>>) => void;
    /** UA-detected GitHub Copilot client. Forwarded to translators via the
     *  transient `_copilotClient` credential flag (see openai-responses → openai). */
    copilotClient?: boolean;
  }
) {
  // Claude Code's inline tool_addition blocks reach only Anthropic-native targets; everywhere
  // else their definitions move into tools[] (copy-on-write).
  const hoistDeferredTools =
    sourceFormat === FORMATS.CLAUDE &&
    !(targetFormat === FORMATS.CLAUDE && acceptsInlineToolAdditions(provider));
  // The translator edits messages in place (tool call ids, reasoning, roles); a combo shares
  // message objects between its targets, so it works on its own copies.
  let result = ownMessages(
    hoistDeferredTools && body && typeof body === "object" ? hoistToolAdditions(body) : body
  );
  const use9CharId = options?.normalizeToolCallId === true;
  const preserveDeveloperRole = options?.preserveDeveloperRole;
  const connectionCacheOverride = resolveConnectionCacheOverride(
    (credentials as { providerSpecificData?: unknown } | null)?.providerSpecificData
  );

  // A Claude request's effort for this turn can sit on the last system directive (a change made
  // mid-conversation). The steps below read only the top-level effort, so move it there first.
  // A "default" reasoning rule matched without seeing the directive and would overwrite it, so
  // then the directive stays in the messages and the translator reads it from there.
  if (
    sourceFormat === FORMATS.CLAUDE &&
    targetFormat !== FORMATS.CLAUDE &&
    (result as { _trouteaiReasoningRule?: { effortMode?: string } })?._trouteaiReasoningRule
      ?.effortMode !== "default"
  ) {
    result = hoistSystemDirectiveEffort(result);
  }

  // Phase 2: Apply thinking budget control before normalization
  result = applyThinkingBudget(result);
  // Explicit reasoning-routing policies are final. The marker is internal and is
  // consumed here before any provider translation can see it.
  result = applyReasoningRuleDirective(result);

  // Normalize thinking config: remove if lastMessage is not user
  normalizeThinkingConfig(result);

  // Ensure tool_calls have id; optionally normalize to 9-char for providers like Mistral
  ensureToolCallIds(result, { use9CharId });

  // Fix missing tool responses (insert empty tool_result if needed; for Kiro a failed result
  // that says the call was interrupted)
  // Results a client placed after a later message go back into their turn first.
  repairDisplacedToolResults(result);
  fixMissingToolResponses(
    result,
    targetFormat === FORMATS.KIRO
      ? { interrupted: INTERRUPTED_TOOL_RESULT, nextTurnOnly: true }
      : {}
  );

  // Strip orphaned tool results (tool_result/role:tool with no matching tool_call). Kiro keeps
  // a Claude-format orphan's content as text (its call was compacted away, its result was not).
  stripOrphanedToolResults(result, { keepText: targetFormat === FORMATS.KIRO });

  // Normalize roles: developer→system unless preserved, system→user for incompatible models.
  // This handles (1) sourceFormat openai with messages containing developer → non-openai target
  // or preserveDeveloperRole=false, and (2) all other paths where result.messages already exists.
  if (result.messages && Array.isArray(result.messages)) {
    result.messages = normalizeRoles(
      result.messages,
      provider || "",
      model || "",
      targetFormat,
      preserveDeveloperRole
    );
  }

  // Hoist any system message at index > 0 onto index 0 for providers that reject
  // a non-first system role (systemMessageMustBeFirst(), provider set in
  // translator/helpers/strictSystemHoist.ts). Runs for every path — including same-format
  // (OpenAI→OpenAI) passthrough, where none of the format-specific translators below
  // execute — so a client-injected mid-array system message (OpenCode/Kilo Code style
  // clients) is still normalized before reaching the upstream. No-op for non-strict
  // providers and for already-compliant requests (prompt-cache prefix stability).
  // A Claude request is left out: its system turns are demoted in place after the translation
  // (demoteMidSystemMessages below), since hoisting the Claude array reorders the conversation.
  if (
    targetFormat === FORMATS.OPENAI &&
    sourceFormat !== FORMATS.CLAUDE &&
    result.messages &&
    Array.isArray(result.messages)
  ) {
    result.messages = hoistLeadingSystemMessage(result.messages, provider);
  }

  // If same format, skip translation steps
  if (sourceFormat !== targetFormat) {
    // Check for direct translation path first (e.g., Claude → Gemini, Claude → Kiro)
    const directTranslator = getRequestTranslator(sourceFormat, targetFormat);
    if (
      directTranslator &&
      sourceFormat !== FORMATS.OPENAI &&
      targetFormat !== FORMATS.OPENAI &&
      useDirectTranslator(sourceFormat, targetFormat)
    ) {
      // Thread the routed provider id so target translators can apply provider-specific
      // quirks (e.g. Vertex rejects function_call.id). Kiro also takes the client's body
      // from before compression: its first user message seeds the conversation id.
      const kiroPreCompression =
        targetFormat === FORMATS.KIRO && options?.preCompressionBody != null;
      const directCredentials =
        provider != null || kiroPreCompression
          ? {
              ...(credentials && typeof credentials === "object" ? credentials : {}),
              ...(provider != null ? { _provider: provider } : {}),
              ...(kiroPreCompression ? { _preCompressionBody: options.preCompressionBody } : {}),
            }
          : credentials;
      result = directTranslator(model, result, stream, directCredentials);
    } else {
      // Fallback: hub-and-spoke via OpenAI
      // Step 1: source -> openai (if source is not openai)
      if (sourceFormat !== FORMATS.OPENAI) {
        const toOpenAI = getRequestTranslator(sourceFormat, FORMATS.OPENAI);
        if (toOpenAI) {
          // Forward Copilot UA marker to source→openai translators only.
          const hasTargetHint = targetFormat != null;
          // Forward the cache_control-preservation intent so the
          // source→openai translator (e.g. claudeToOpenAIRequest) keeps the
          // client's breakpoints — but ONLY for providers that honor explicit
          // OpenAI-format cache_control (DashScope/alibaba, Xiaomi MiMo). Generic
          // / implicit-cache OpenAI providers (openai/codex/azure) must still be
          // stripped.
          const preserveCacheControl =
            options?.preserveCacheControl === true &&
            providerHonorsOpenAIFormatCacheControl(provider, connectionCacheOverride, model);
          // The routed provider lets claudeToOpenAIRequest keep service_tier only for targets
          // that take it.
          const hasStep1Provider = provider != null;
          const step1Credentials =
            options?.copilotClient || hasTargetHint || hasStep1Provider || preserveCacheControl
              ? {
                  ...(credentials && typeof credentials === "object" ? credentials : {}),
                  ...(options?.copilotClient ? { _copilotClient: true } : {}),
                  ...(hasTargetHint ? { _targetFormat: targetFormat } : {}),
                  ...(hasStep1Provider ? { _provider: provider } : {}),
                  ...(preserveCacheControl ? { _preserveCacheControl: true } : {}),
                }
              : credentials;
          result = toOpenAI(model, result, stream, step1Credentials);
          // A Responses body only gets its messages in this step, after the first role pass.
          // Normalize them now, before a non-OpenAI target consumes the pivot: Gemini,
          // Antigravity, Kiro and others have no `developer` role and would drop those turns.
          if (
            sourceFormat === FORMATS.OPENAI_RESPONSES &&
            targetFormat !== FORMATS.OPENAI &&
            Array.isArray(result.messages)
          ) {
            result.messages = normalizeRoles(
              result.messages,
              provider || "",
              model || "",
              targetFormat,
              preserveDeveloperRole
            );
          }
          // Log OpenAI intermediate format
          reqLogger?.logOpenAIRequest?.(result);
        }
      }

      // A Responses target loses `messages` in step 2, so the caller gets the OpenAI pivot's
      // transcript here, for every source format, for the write side (the replay cache keys
      // plain turns on it). No replay on this pass: the Chat -> Responses step drops
      // reasoning_content, so a lookup here would only count replays that never reach the
      // upstream. Run replayOpenAIReasoningMessage here once that step sends reasoning items.
      if (targetFormat === FORMATS.OPENAI_RESPONSES && Array.isArray(result.messages)) {
        const pivotProvider = String(provider ?? "");
        const pivotModel = String(model ?? "");
        const pivotReasoner =
          pivotProvider !== "kimi-coding" &&
          pivotProvider !== "kimi-coding-apikey" &&
          requiresReasoningReplay({
            provider: pivotProvider,
            model: pivotModel,
            thinkingEnabled: hasThinkingConfig(result),
            supportsReasoning: supportsReasoning({ provider: pivotProvider, model: pivotModel }),
            interleavedField:
              getResolvedModelCapabilities({ provider: pivotProvider, model: pivotModel })
                ?.interleavedField ?? null,
          });
        if (pivotReasoner) {
          const messages = result.messages as Array<Record<string, unknown>>;
          options?.onReasoningReplayHistory?.(snapshotReasoningReplayHistory(messages));
        }
      }

      // Step 2: openai -> target (if target is not openai)
      if (targetFormat !== FORMATS.OPENAI) {
        const fromOpenAI = getRequestTranslator(FORMATS.OPENAI, targetFormat);
        if (fromOpenAI) {
          const hasNs = options?.signatureNamespace != null;
          const hasPreCompression = options?.preCompressionBody != null;
          const hasCopilot = options?.copilotClient === true;
          const hasProvider = provider != null;
          const translationCredentials =
            hasNs || hasPreCompression || hasCopilot || hasProvider
              ? {
                  ...(credentials && typeof credentials === "object" ? credentials : {}),
                  // Scoped by model family, the same key the answer stream stores under, so a Claude
                  // model on the same connection never replays a Gemini signature.
                  ...(hasNs
                    ? {
                        _signatureNamespace: scopeGeminiThoughtSignatureNamespace(
                          options.signatureNamespace,
                          model
                        ),
                      }
                    : {}),
                  ...(hasPreCompression ? { _preCompressionBody: options.preCompressionBody } : {}),
                  ...(hasCopilot ? { _copilotClient: true } : {}),
                  // Routed provider id so target translators can apply provider-specific
                  // quirks (e.g. Vertex rejects function_call.id).
                  ...(hasProvider ? { _provider: provider } : {}),
                }
              : credentials;
          // The step-2 translators build a new object, which drops the identity map step 1
          // attached; without it namespace sub-tool calls come back flattened, and a Responses
          // client (Codex) refuses them as an unsupported call.
          const identityMap = (result as Record<string, unknown>)?._namespaceToolIdentityMap;
          const translated = fromOpenAI(model, result, stream, translationCredentials);
          if (
            identityMap instanceof Map &&
            translated &&
            typeof translated === "object" &&
            !((translated as Record<string, unknown>)._namespaceToolIdentityMap instanceof Map)
          ) {
            Object.defineProperty(translated, "_namespaceToolIdentityMap", {
              value: identityMap,
              enumerable: false,
              configurable: true,
              writable: true,
            });
          }
          result = translated;
        }
      }
    }
  }

  // Resolve reasoning-replay status up-front: it gates both the reasoning_content
  // strip in filterToOpenAIFormat below (it must NOT strip client reasoning for
  // replay providers) and the cache re-injection further down.
  const normalizedProvider = String(provider ?? "");
  const normalizedModel = String(model ?? "");
  const isKimiCoding =
    normalizedProvider === "kimi-coding" || normalizedProvider === "kimi-coding-apikey";
  const requiresAuthenticReasoning = requiresAuthenticReasoningContent(
    normalizedProvider,
    normalizedModel
  );
  const resolvedCapabilities = getResolvedModelCapabilities({
    provider: normalizedProvider,
    model: normalizedModel,
  });
  const isReasoner = requiresReasoningReplay({
    provider: normalizedProvider,
    model: normalizedModel,
    thinkingEnabled: hasThinkingConfig(result),
    supportsReasoning: supportsReasoning({ provider: normalizedProvider, model: normalizedModel }),
    interleavedField: resolvedCapabilities?.interleavedField ?? null,
  });

  // Claude -> OpenAI for a provider that takes a system message only first: later system turns
  // become user turns where they are.
  if (
    sourceFormat === FORMATS.CLAUDE &&
    targetFormat === FORMATS.OPENAI &&
    Array.isArray(result.messages)
  ) {
    result.messages = demoteMidSystemMessages(result.messages, provider);
  }

  // Always normalize to clean OpenAI format when target is OpenAI
  // This handles hybrid requests (e.g., OpenAI messages + Claude tools)
  if (targetFormat === FORMATS.OPENAI) {
    // Preserve client cache_control breakpoints only for providers that
    // honor explicit OpenAI-format markers (DashScope/alibaba, Xiaomi MiMo) when
    // requested upstream; generic/implicit-cache OpenAI providers stay stripped.
    // The model matters for a provider that serves several vendors (OpenRouter: anthropic/* only).
    const preserveOpenAICacheControl =
      options?.preserveCacheControl === true &&
      providerHonorsOpenAIFormatCacheControl(provider, connectionCacheOverride, model);
    result = filterToOpenAIFormat(result, {
      preserveCacheControl: preserveOpenAICacheControl,
      preservePromptCacheBreakpoint: providerAcceptsPromptCacheBreakpoint(provider),
      // Regression guard: keep client reasoning_content for replay providers.
      preserveReasoningContent: isReasoner,
      // Moonshot's Chat API accepts its own OpenAI-compatible `video_url` block.
      preserveVideoUrl: normalizedProvider === "moonshot" || normalizedProvider === "kimi",
      // The same decision normalizeRoles made above; never undo it here.
      preserveDeveloperRole: resolvePreserveDeveloperRole(preserveDeveloperRole, provider),
    });
    // OpenRouter relays the breakpoints to Anthropic, which takes 4 at most. The Claude target
    // path caps them in prepareClaudeRequest; Bedrock's executor caps its cache points itself.
    if (preserveOpenAICacheControl && normalizedProvider === "openrouter") {
      limitOpenAICacheBreakpoints(result);
    }
  }

  // Final step: prepare request for Claude format endpoints
  // Preserve cache_control when:
  // 1. Claude passthrough mode (Claude → Claude), OR
  // 2. Explicitly requested via options (for caching-aware clients like Claude Code)
  // When preserve-mode has nothing to preserve (the client sent no cache_control
  // anywhere), fall back to the standard heuristic so the request never ships
  // with zero prompt-cache breakpoints. Translator-path only — the CC relay
  // path keeps its "never supplement" contract.
  if (targetFormat === FORMATS.CLAUDE) {
    const isClaudePassthrough = sourceFormat === FORMATS.CLAUDE;
    const preserveCache = isClaudePassthrough || options?.preserveCacheControl === true;
    result = prepareClaudeRequest(result, provider, preserveCache, model, {
      fallbackToHeuristicWhenNoMarkers: true,
      reasoningCacheScope: options?.reasoningCacheScope,
    });
  }

  // Normalize openai-responses input shape for providers that require list input.
  if (targetFormat === FORMATS.OPENAI_RESPONSES) {
    result = normalizeOpenAIResponsesRequest(result);
  }

  // Second role normalization: only for OPENAI_RESPONSES. Here messages are built from input
  // after the translation step, so the first normalizeRoles (above) did not see them. For
  // sourceFormat openai with messages already on the body, the first block handles developer
  // → system (non-openai target or preserveDeveloperRole=false); no second pass needed.
  if (
    sourceFormat === FORMATS.OPENAI_RESPONSES &&
    result.messages &&
    Array.isArray(result.messages)
  ) {
    result.messages = normalizeRoles(
      result.messages,
      provider || "",
      model || "",
      targetFormat,
      preserveDeveloperRole
    );
  }

  if (result.tools !== undefined) {
    result.tools = coerceToolSchemas(result.tools);
    result.tools = sanitizeToolDescriptions(result.tools);
    if (targetFormat === FORMATS.OPENAI_RESPONSES) {
      result.tools = injectOptionalEnumOmissionForTools(result.tools);
    }
  }

  if (
    targetFormat === FORMATS.OPENAI &&
    !requiresAuthenticReasoning &&
    result.messages &&
    Array.isArray(result.messages)
  ) {
    result.messages = injectEmptyReasoningContentForToolCalls(result.messages, provider, model);
  }

  // Ensure unique tool_call ids on final payload (translators may have introduced duplicates)
  ensureToolCallIds(result, { use9CharId });
  repairDisplacedToolResults(result);
  fixMissingToolResponses(result);
  stripOrphanedToolResults(result);

  if (result.tools) {
    result.tools = coerceToolSchemas(result.tools);
    result.tools = sanitizeToolDescriptions(result.tools);
  }

  // Reasoning Replay Cache: Re-inject cached reasoning_content for
  // thinking-mode models (DeepSeek V4, Kimi K2, Qwen-Thinking, etc.) when
  // clients omit it from the conversation history. Without this, DeepSeek V4
  // returns 400: "The reasoning_content in the thinking mode must be passed
  // back to the API."
  // isReasoner / normalizedProvider / normalizedModel / resolvedCapabilities were
  // resolved up-front (before the OpenAI-format filter) so the reasoning strip
  // could honor reasoning-replay providers.
  if (isReasoner && !isKimiCoding && result.messages && Array.isArray(result.messages)) {
    const canReplayReasoningOnly = isReasoningOnlyReplayTarget(normalizedProvider, normalizedModel);
    const ctx: OpenAIReplayContext = {
      canReplayReasoningOnly,
      requiresAuthenticReasoning: requiresAuthenticReasoning,
      reasoningCacheScope: options?.reasoningCacheScope,
      plainTurnKey: plainTurnKeys(
        result.messages,
        options?.reasoningCacheScope,
        canReplayReasoningOnly
      ),
    };

    for (const [messageIndex, msg] of result.messages.entries()) {
      if (msg?.role !== "assistant") continue;

      // Claude format: tool_use lives in content[] blocks, not msg.tool_calls
      const hasToolUseBlocks =
        msg.partial !== true &&
        !hasOpenAIToolCalls(msg) &&
        Array.isArray(msg.content) &&
        msg.content.some((b) => b?.type === "tool_use");

      if (!hasToolUseBlocks) {
        replayOpenAIReasoningMessage(msg, messageIndex, ctx);
        continue;
      }

      // ── Claude-format message ──
      // Has tool_use blocks but no thinking block yet.
      // Reasoning models (Kimi K2, etc.) require a thinking block before tool_use
      // on multi-turn or they regenerate the same tool call infinitely.
      const hasThinkingBlock = msg.content.some(
        (b) => b?.type === "thinking" || b?.type === "redacted_thinking"
      );
      if (hasThinkingBlock) continue;

      const firstToolUseIdx = msg.content.findIndex((b) => b?.type === "tool_use");
      const firstToolUseId = msg.content[firstToolUseIdx]?.id;
      let thinking: string | null = null;
      if (typeof firstToolUseId === "string" && firstToolUseId) {
        thinking = lookupReasoning(
          buildToolCallCacheKey(options?.reasoningCacheScope, firstToolUseId)
        );
        if (thinking) recordReplay();
      }
      if (!thinking) {
        if (requiresAuthenticReasoning) continue;
        // Fallback: inject placeholder (must be non-empty for kimi-coding)
        thinking = NON_ANTHROPIC_THINKING_PLACEHOLDER;
      }
      // A new content array: the blocks are the caller's (see ownMessages).
      msg.content = [
        ...msg.content.slice(0, firstToolUseIdx),
        { type: "thinking", thinking },
        ...msg.content.slice(firstToolUseIdx),
      ];
    }
  } else if (
    !isReasoner &&
    targetFormat === FORMATS.OPENAI &&
    result.messages &&
    Array.isArray(result.messages)
  ) {
    for (const msg of result.messages) {
      for (const field of OPENAI_INCOMPATIBLE_ECHO_FIELDS) {
        if (msg[field] !== undefined) {
          delete msg[field];
        }
      }
    }
  }

  return result;
}

// Translate response chunk: target -> openai -> source
export function translateResponse(targetFormat, sourceFormat, chunk, state) {
  // If same format, return as-is — but never propagate the null/flush signal as a
  // literal `[null]`, which leaks an empty `data: null` SSE event between chunks and
  // crashes strict clients.
  if (sourceFormat === targetFormat) {
    return chunk == null ? [] : [chunk];
  }

  let results = [chunk];
  let openaiResults = null; // Store OpenAI intermediate results

  // Check for direct translation path first (e.g., Gemini → Claude, Kiro → Claude)
  const directTranslator = getResponseTranslator(targetFormat, sourceFormat);
  if (
    directTranslator &&
    targetFormat !== FORMATS.OPENAI &&
    sourceFormat !== FORMATS.OPENAI &&
    (targetFormat !== FORMATS.KIRO || isKiroAnthropicAnswer(chunk, state))
  ) {
    const converted = directTranslator(chunk, state);
    if (converted) {
      results = Array.isArray(converted) ? converted : [converted];
    } else {
      results = [];
    }
    return results;
  }

  // Fallback: hub-and-spoke via OpenAI
  // Step 1: target -> openai (if target is not openai)
  if (targetFormat !== FORMATS.OPENAI) {
    const toOpenAI = getResponseTranslator(targetFormat, FORMATS.OPENAI);
    if (toOpenAI) {
      results = [];
      const converted = toOpenAI(chunk, state);
      if (converted) {
        results = Array.isArray(converted) ? converted : [converted];
        openaiResults = results; // Store OpenAI intermediate
      }
    }
  }

  // Step 2: openai -> source (if source is not openai)
  if (sourceFormat !== FORMATS.OPENAI) {
    const fromOpenAI = getResponseTranslator(FORMATS.OPENAI, sourceFormat);
    if (fromOpenAI) {
      const finalResults = [];
      for (const r of results) {
        const converted = fromOpenAI(r, state);
        if (converted) {
          finalResults.push(...(Array.isArray(converted) ? converted : [converted]));
        }
      }
      // Flush: pass null to source-format translator even when Step 1 produced no output.
      // This is critical for formats like openai-responses that emit terminal events
      // (e.g., response.completed with total_tokens) in their flush handler.
      // Claude also defers its final events until usage arrives; its null call is
      // guarded by claudeFinalSent, so it is safe to flush it after Step 1 output too.
      // Responses does the same when Step 1's own flush ends the turn without usage (a
      // Gemini stream closed by its [DONE]); its null call is guarded by completedSent.
      if (
        chunk === null &&
        (results.length === 0 ||
          sourceFormat === FORMATS.CLAUDE ||
          sourceFormat === FORMATS.OPENAI_RESPONSES)
      ) {
        const converted = fromOpenAI(null, state);
        if (converted) {
          finalResults.push(...(Array.isArray(converted) ? converted : [converted]));
        }
      }
      results = finalResults;
    }
  }

  // Attach OpenAI intermediate results for logging
  if (openaiResults && sourceFormat !== FORMATS.OPENAI && targetFormat !== FORMATS.OPENAI) {
    (results as { _openaiIntermediate?: unknown })._openaiIntermediate = openaiResults;
  }

  return results;
}

// Check if translation needed
export function needsTranslation(sourceFormat, targetFormat) {
  return sourceFormat !== targetFormat;
}

// Initialize state for streaming response based on format
export function initState(sourceFormat) {
  // Base state for all formats
  const base = {
    messageId: null,
    model: null,
    textBlockStarted: false,
    thinkingBlockStarted: false,
    inThinkingBlock: false,
    currentBlockIndex: null,
    toolCalls: new Map(),
    finishReason: null,
    finishReasonSent: false,
    usage: null,
    contentBlockIndex: -1,
  };

  // Add openai-responses specific fields
  if (sourceFormat === FORMATS.OPENAI_RESPONSES) {
    return {
      ...base,
      seq: 0,
      responseId: newResponseId(),
      created: Math.floor(Date.now() / 1000),
      started: false,
      msgTextBuf: {},
      msgItemAdded: {},
      msgContentAdded: {},
      msgItemDone: {},
      reasoningId: "",
      reasoningIndex: -1,
      reasoningBuf: "",
      reasoningPartAdded: false,
      reasoningDone: false,
      inThinking: false,
      parseTextualReasoningTags: false,
      funcArgsBuf: {},
      funcNames: {},
      funcCallIds: {},
      funcArgsDone: {},
      funcItemAdded: {},
      funcItemDone: {},
      completedOutputItems: [],
      completedSent: false,
    };
  }

  return base;
}

// Initialize all translators (no-op, kept for backward compatibility)
export function initTranslators() {
  bootstrapTranslatorRegistry();
}
