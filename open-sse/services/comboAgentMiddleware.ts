/**
 * comboAgentMiddleware.ts — Combo Agent Features
 *
 * Implements the "combo as agent" features:
 *
 * 1. **System Message Override**: If the combo defines a `system_message`,
 *    it is injected as the first system message, replacing any existing system message.
 *
 * 2. **Tool Filter Regex**: If the combo defines a `tool_filter_regex`,
 *    only tools whose name matches the pattern are forwarded to the provider.
 *
 * 3. **Context Caching Protection**: the pin of `context_cache_protection` is kept
 *    server-side (combo/comboSetup.ts, session_model_history). Here a
 *    `<trouteaiModel>` tag left in the message history is only stripped before the
 *    request goes to the provider.
 *
 * All features are opt-in per combo and backward compatible with existing setups.
 */

import { isFingerprintProvider } from "./combo/fingerprintExpansion.ts";

interface ComboConfig {
  system_message?: string | null;
  tool_filter_regex?: string | null;
  context_cache_protection?: number | boolean;
  [key: string]: unknown;
}

interface Message {
  role?: string;
  content?: unknown;
  [key: string]: unknown;
}

// ── Context Caching Tag ─────────────────────────────────────────────────────

// Detection / extraction pattern. The newline runs combo.ts streaming wraps the
// tag with are irrelevant to *finding* the tag or capturing the model id,
// so they are intentionally NOT matched here: an unbounded `(?:\\n|\n|\r)*` prefix
// on this unanchored regex made `.test()` / `.exec()` run in O(n²) on inputs with
// many newlines (polynomial ReDoS — CodeQL js/polynomial-redos). Non-global
// so `.exec()` / `.test()` stay stateless (a global regex carries lastIndex between
// calls and would skip matches).
const CACHE_TAG_PATTERN = /<trouteaiModel>([^<]+)<\/trouteaiModel>/;

// Global variant for `.replace()` callers that must strip EVERY tag (a non-global
// regex only removes the first match, so a message carrying more than one
// <trouteaiModel> tag — e.g. an Open WebUI follow-up/title request that inlines the
// whole chat history — leaked the remaining tags to the provider, defeating the
// cache-session protection stripModelTags enforces). This variant still
// consumes the newline run wrapping the tag (combo.ts streaming) so removal
// leaves no blank line, but the runs are BOUNDED ({0,16}) to keep the regex linear
// (no polynomial backtracking); 16 is far beyond any real streaming wrap.
const CACHE_TAG_PATTERN_GLOBAL =
  /(?:\\n|\n|\r){0,16}<trouteaiModel>([^<]+)<\/trouteaiModel>(?:\\n|\n|\r){0,16}/g;

// ── System Message Override ──────────────────────────────────────────────────

/**
 * Replace or inject a system message at the beginning of the messages array.
 * Existing system messages are removed if a combo override is set.
 */
export function applySystemMessageOverride(messages: Message[], systemMessage: string): Message[] {
  // Remove all existing system messages
  const filtered = messages.filter((m) => m.role !== "system");
  // Inject combo system message at start
  return [{ role: "system", content: systemMessage }, ...filtered];
}

// ── Tool Filter Regex ────────────────────────────────────────────────────────

/**
 * Filter the tools array, keeping only tools whose name matches the regex.
 * Returns the original array unchanged if pattern is null/empty.
 */
export function applyToolFilter(
  tools: unknown[] | undefined,
  pattern: string | null | undefined
): unknown[] | undefined {
  if (!tools || !pattern) return tools;

  let regex: RegExp;
  try {
    regex = new RegExp(pattern);
  } catch {
    // Invalid regex — return tools unchanged rather than crashing
    console.warn(`[ComboAgent] Invalid tool_filter_regex: "${pattern}"`);
    return tools;
  }

  return tools.filter((tool) => {
    const t = tool as Record<string, unknown>;
    // Support both OpenAI format ({ function: { name } }) and Anthropic ({ name })
    const name = (t.function as Record<string, unknown> | undefined)?.name ?? t.name ?? "";
    return regex.test(String(name));
  });
}

/**
 * Strip all <trouteaiModel> tags from message content before forwarding to the provider.
 * The tag is an internal TRouteAI marker; providers must never see it or their
 * cache will treat every tagged request as a new session.
 */
export function stripModelTags(messages: Message[]): Message[] {
  return messages.map((msg) => {
    if (typeof msg.content === "string" && CACHE_TAG_PATTERN.test(msg.content)) {
      return { ...msg, content: msg.content.replace(CACHE_TAG_PATTERN_GLOBAL, "").trimEnd() };
    }
    return msg;
  });
}

// ── Main Middleware ──────────────────────────────────────────────────────────

/**
 * Apply all combo agent features to the request body.
 * Safe to call with null/undefined comboConfig — returns body unchanged.
 */
export function applyComboAgentMiddleware(
  body: Record<string, unknown>,
  comboConfig: ComboConfig | null | undefined,
  providerModel: string // "provider/model" string for context caching
): { body: Record<string, unknown>; pinnedModel: string | null } {
  if (!comboConfig) return { body, pinnedModel: null };

  const hasMessages = Array.isArray(body.messages);
  const isResponsesRequest =
    Object.prototype.hasOwnProperty.call(body, "input") ||
    Object.prototype.hasOwnProperty.call(body, "instructions");
  const systemMessage =
    typeof comboConfig.system_message === "string" && comboConfig.system_message.trim()
      ? comboConfig.system_message
      : null;
  let messages: Message[] = hasMessages ? [...(body.messages as Message[])] : [];
  let pinnedModel: string | null = null;

  // Context cache pinning is handled server-side in combo.ts via
  // session_model_history. No client-side <trouteaiModel> tag extraction needed.
  pinnedModel = null;

  // 2. System message override. Responses API uses top-level instructions instead of messages.
  if (systemMessage && !isResponsesRequest) {
    messages = applySystemMessageOverride(messages, systemMessage);
  }

  // 3. Tool filter
  const filteredTools = applyToolFilter(
    body.tools as unknown[] | undefined,
    comboConfig.tool_filter_regex
  );

  // 4. Strip internal <trouteaiModel> tags before forwarding to provider
  //    These tags are TRouteAI-internal markers and must never reach the provider
  //    since providers would treat each tagged request as a new cache session.
  messages = stripModelTags(messages);

  return {
    body: {
      ...body,
      ...(isResponsesRequest && systemMessage ? { instructions: systemMessage } : {}),
      ...(hasMessages ? { messages } : {}),
      ...(filteredTools !== body.tools && { tools: filteredTools }),
    },
    pinnedModel,
  };
}

// ── System Prompt Template Expansion ─────────────────────────────────

export interface ComboSystemPromptTemplateContext {
  modelId: string;
  providerId: string;
  account: string;
  fingerprint: string;
}

/**
 * Replace allowlisted `{{TOKEN}}` placeholders in a single left-to-right scan.
 * No regex (ReDoS-averse) and no recursion: an expanded value is
 * appended to the output and never re-scanned. Unknown tokens ({{FOO}}) and
 * dangling "{{" stay literal.
 */
function expandStringTemplates(value: string, values: Record<string, string>): string {
  let out = "";
  let rest = value;
  while (rest.length > 0) {
    const start = rest.indexOf("{{");
    if (start === -1) {
      out += rest;
      break;
    }
    const end = rest.indexOf("}}", start + 2);
    if (end === -1) {
      out += rest;
      break;
    }
    const token = rest.slice(start, end + 2);
    out += rest.slice(0, start);
    out += token in values ? values[token] : token;
    rest = rest.slice(end + 2);
  }
  return out;
}

/**
 * Expand allowlisted placeholders in the combo-injected system prompt.
 *
 * Strictly scoped to the content the combo override produced — never
 * client-owned system content:
 *   - Responses API body (has `instructions`) → expand `body.instructions`.
 *   - messages body → expand `body.messages[0]` when it is the injected combo
 *     system message (the override filters all system messages and injects its
 *     own at index 0 with string content).
 *   - otherwise → body unchanged.
 */
export function expandComboSystemPromptTemplates(
  body: Record<string, unknown>,
  ctx: ComboSystemPromptTemplateContext
): Record<string, unknown> {
  const values: Record<string, string> = {
    "{{MODEL_ID}}": ctx.modelId,
    "{{PROVIDER_ID}}": ctx.providerId,
    "{{ACCOUNT}}": ctx.account,
    "{{FINGERPRINT}}": ctx.fingerprint,
  };
  const result = { ...body };
  if (typeof result.instructions === "string") {
    result.instructions = expandStringTemplates(result.instructions, values);
    return result;
  }
  const messages = result.messages;
  if (Array.isArray(messages)) {
    const first = messages[0] as Record<string, unknown> | undefined;
    if (
      first &&
      (first.role === "system" || first.role === "developer") &&
      typeof first.content === "string"
    ) {
      const next = [...messages];
      next[0] = { ...first, content: expandStringTemplates(first.content, values) };
      result.messages = next;
    }
  }
  return result;
}

/**
 * Gate + expand: expand the combo `system_message` template placeholders only
 * when the combo actually defines a non-empty `system_message`. Client-owned
 * content passes through untouched (single gate shared by every dispatch path).
 */
export function expandComboSystemPromptIfPresent(
  body: Record<string, unknown>,
  combo: { system_message?: string | null },
  ctx: ComboSystemPromptTemplateContext
): Record<string, unknown> {
  if (typeof combo.system_message === "string" && combo.system_message.trim()) {
    return expandComboSystemPromptTemplates(body, ctx);
  }
  return body;
}

/**
 * Resolve the device fingerprint for a combo target.
 * Only fingerprint-based providers carry fingerprints (see isFingerprintProvider).
 * Priority: explicit pin (`pinnedFingerprint`, combo builder) → the `@fp:`
 * suffix in `executionKey` (auto-rotation).
 * Returns null when none is knowable (the first fingerprint of an auto-rotated
 * set keeps the bare execution key — documented limitation).
 */
export function resolveTargetFingerprint(target: {
  provider: string;
  pinnedFingerprint?: string;
  executionKey?: string;
}): string | null {
  if (!isFingerprintProvider(target.provider)) return null;
  if (target.pinnedFingerprint) return target.pinnedFingerprint;
  const key = target.executionKey;
  if (key) {
    const marker = "@fp:";
    const idx = key.lastIndexOf(marker);
    if (idx !== -1) return key.slice(idx + marker.length);
  }
  return null;
}
