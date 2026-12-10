// OpenAI helper functions for translator

import { invalidRequestError } from "./claudeRequestParts.ts";
import { geminiFunctionParameters } from "./geminiFunctionParameters.ts";

// Valid OpenAI content block types
// `input_audio` / `audio_url` so audio
// parts survive `filterToOpenAIFormat()` on OpenAI-target passthrough routes.
export const VALID_OPENAI_CONTENT_TYPES = [
  "text",
  "image_url",
  "image",
  "file_url",
  "file",
  "document",
  "input_audio",
  "audio_url",
];

/**
 * The standard fields of each content-part type, beyond `type`. A known-type part is rebuilt
 * from this list, so client metadata riding on it (a compaction `message_id` on a text part)
 * never reaches strict validators that reject unknown properties. The lists include the other
 * payload shapes the file/document conversion below reads; an `image` part keeps a Claude-style
 * `source` so a hybrid request does not lose its picture. `cache_control` is handled apart.
 */
export const OPENAI_CONTENT_PART_FIELDS: Record<string, readonly string[]> = {
  text: ["text"],
  image_url: ["image_url"],
  image: ["image", "image_url", "source"],
  file_url: ["file_url"],
  file: ["file", "file_url", "name", "content", "text"],
  document: ["document", "file", "file_url", "name", "content", "text"],
  input_audio: ["input_audio"],
  audio_url: ["audio_url"],
  video_url: ["video_url"],
};
const CLAUDE_TOOL_CHOICE_REQUIRED = "an" + "y";

// Filter messages to OpenAI standard format
// Remove: redacted_thinking, and other non-OpenAI blocks
// Convert: thinking blocks → reasoning_content on the message
export interface FilterToOpenAIFormatOptions {
  /** Keep `cache_control` on content blocks (providers that honor OpenAI-format breakpoints). */
  preserveCacheControl?: boolean;
  /** Keep Moonshot's non-standard `video_url` content block. */
  preserveVideoUrl?: boolean;
  /** Keep `reasoning_content` on tool-call assistant turns (reasoning-replay providers). */
  preserveReasoningContent?: boolean;
  /** Keep the `developer` role (targets that accept it); otherwise it is lowered to `system`. */
  preserveDeveloperRole?: boolean;
  /** Keep OpenAI's explicit prompt-caching `prompt_cache_breakpoint` on content parts. */
  preservePromptCacheBreakpoint?: boolean;
}

function hasToolCalls(msg: { tool_calls?: unknown }): boolean {
  return Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
}

export function filterToOpenAIFormat(body, opts: FilterToOpenAIFormatOptions = {}) {
  // When the routed provider honors OpenAI-format cache_control
  // breakpoints (DashScope/alibaba, Xiaomi MiMo, etc.) and preservation was
  // requested upstream, keep the `cache_control` field on each content block
  // instead of destructuring it away. `signature` is always stripped.
  const preserveCacheControl = opts?.preserveCacheControl === true;
  // Moonshot's native Chat API extends OpenAI content blocks with `video_url`.
  // Keep that extension opt-in so generic OpenAI-compatible providers still
  // receive only the standard allowlist below.
  const preserveVideoUrl = opts?.preserveVideoUrl === true;
  // The OpenAI-format filter strips reasoning_content from tool-call assistant turns to stop O(n^2)
  // context growth — but reasoning-replay providers (DeepSeek V4, Kimi K2, etc.)
  // REQUIRE the client's reasoning_content to be passed back, so keep it for them
  // (the caller sets this when the routed model needs reasoning replay).
  const preserveReasoningContent = opts?.preserveReasoningContent === true;
  const preserveDeveloperRole = opts?.preserveDeveloperRole === true;
  // OpenAI's explicit prompt caching marks prefix ends with `prompt_cache_breakpoint` on content
  // parts. Only providers that take the field get it; strict ones refuse unknown part fields.
  const preservePromptCacheBreakpoint = opts?.preservePromptCacheBreakpoint === true;
  if (!body.messages || !Array.isArray(body.messages)) return body;

  body.messages = body.messages.map((msg) => {
    // Normalize OpenAI Responses-style `developer` role to `system` — many
    // OpenAI-compatible providers reject `developer`.
    // Skipped when the role normalizer decided the target accepts `developer`.
    if (msg.role === "developer" && !preserveDeveloperRole) msg = { ...msg, role: "system" };

    // Keep tool messages as they are, except for `cache_control` on their content blocks. A
    // role:"tool" message becomes a Claude `tool_result` whose content is the message's, so a
    // marker left on a block lands inside `tool_result.content`, which Anthropic refuses
    // ("place it directly on tool_result"). A gateway in front of Anthropic never runs our
    // Claude preparation, so move the marker onto the tool message itself (the openai -> claude
    // step puts it on the tool_result block); for providers that take no OpenAI-format
    // breakpoints it is dropped, as on other blocks.
    if (msg.role === "tool") {
      if (!Array.isArray(msg.content)) return msg;
      let hoisted: unknown;
      let found = false;
      const content = msg.content.map((block) => {
        if (!block || typeof block !== "object" || block.cache_control === undefined) return block;
        found = true;
        const { cache_control, ...rest } = block;
        if (hoisted === undefined) hoisted = cache_control;
        return rest;
      });
      if (!found) return msg;
      const next = { ...msg, content };
      if (preserveCacheControl && next.cache_control === undefined) next.cache_control = hoisted;
      return next;
    }

    // Keep assistant messages with tool_calls, but strip reasoning_content —
    // reasoning blobs inflate context on every subsequent agentic turn (O(n^2)).
    // Exception: reasoning-replay providers must keep client-provided
    // reasoning_content (they 400 without it), so preserve it when requested.
    // An empty `tool_calls: []` carries no tool calls: the key is dropped (several providers
    // answer 400 on an empty array) and the turn goes through the content normalization below.
    if (msg.role === "assistant" && Array.isArray(msg.tool_calls) && !hasToolCalls(msg)) {
      const { tool_calls: _emptyToolCalls, ...withoutToolCalls } = msg;
      msg = withoutToolCalls;
    }

    if (msg.role === "assistant" && hasToolCalls(msg)) {
      if (!preserveReasoningContent && msg.reasoning_content !== undefined) {
        const { reasoning_content, ...cleanMsg } = msg;
        return cleanMsg;
      }
      return msg;
    }

    // Handle string content
    if (typeof msg.content === "string") return msg;

    // Handle array content
    if (Array.isArray(msg.content)) {
      const filteredContent = [];
      let thinkingText = null;

      for (const block of msg.content) {
        if (block == null) {
          throw invalidRequestError("Invalid request: a message's content holds a null entry.");
        }
        // Extract thinking blocks as reasoning_content (OpenAI extended thinking)
        if (block.type === "thinking") {
          thinkingText = block.thinking || block.text || "";
          continue;
        }
        // Skip redacted thinking
        if (block.type === "redacted_thinking") continue;

        // Only keep valid OpenAI content types
        if (
          VALID_OPENAI_CONTENT_TYPES.includes(block.type) ||
          (preserveVideoUrl && block.type === "video_url")
        ) {
          // Rebuild the part from its field list: unknown fields and `signature` are dropped;
          // `cache_control` stays only when the provider honors OpenAI-format cache
          // breakpoints and preservation was requested.
          const allowedFields = OPENAI_CONTENT_PART_FIELDS[block.type] ?? [];
          const cleanBlock: Record<string, unknown> = { type: block.type };
          for (const field of allowedFields) {
            if (block[field] !== undefined) cleanBlock[field] = block[field];
          }
          if (preserveCacheControl && block.cache_control !== undefined) {
            cleanBlock.cache_control = block.cache_control;
          }
          if (preservePromptCacheBreakpoint && block.prompt_cache_breakpoint !== undefined) {
            cleanBlock.prompt_cache_breakpoint = block.prompt_cache_breakpoint;
          }
          if (
            cleanBlock.type === "text" &&
            typeof cleanBlock.text === "string" &&
            cleanBlock.text.length === 0
          ) {
            continue;
          }
          const fileData = (cleanBlock.file_url ?? cleanBlock.file ?? cleanBlock.document) as
            Record<string, unknown> | undefined;
          if (
            (cleanBlock.type === "file" || cleanBlock.type === "document") &&
            !fileData?.url &&
            !fileData?.data
          ) {
            const file = cleanBlock.file as Record<string, unknown> | undefined;
            const fileContent =
              file?.content ?? file?.text ?? cleanBlock.content ?? cleanBlock.text;
            const fileName = file?.name ?? cleanBlock.name ?? "attachment";
            if (typeof fileContent === "string" && fileContent.length > 0) {
              filteredContent.push({ type: "text", text: `[${fileName}]\n${fileContent}` });
              continue;
            }
          }
          filteredContent.push(cleanBlock);
        } else if (block.type === "tool_use") {
          // Convert tool_use to tool_calls format (handled separately)
          continue;
        } else if (block.type === "tool_result") {
          const resultContent = block.content ?? block.text ?? block.output ?? "";
          const resultText =
            typeof resultContent === "string"
              ? resultContent
              : Array.isArray(resultContent)
                ? resultContent
                    .filter((c) => c?.type === "text")
                    .map((c) => c.text)
                    .join("\n")
                : JSON.stringify(resultContent);
          if (typeof resultText === "string" && resultText.length > 0) {
            filteredContent.push({
              type: "text",
              text: `[Tool Result: ${block.tool_use_id ?? block.id ?? "unknown"}]\n${resultText}`,
            });
          }
        }
      }

      // If all content was filtered, add empty text
      if (filteredContent.length === 0) {
        filteredContent.push({ type: "text", text: "" });
      }

      const result = { ...msg, content: filteredContent };
      // Attach thinking as reasoning_content for OpenAI extended thinking format
      if (thinkingText && msg.role === "assistant") {
        result.reasoning_content = thinkingText;
      }
      return result;
    }

    return msg;
  });

  // Filter out messages with only empty text (but NEVER filter tool messages)
  body.messages = body.messages.filter((msg) => {
    // Always keep tool messages
    if (msg.role === "tool") return true;
    // Always keep assistant messages with tool_calls
    if (msg.role === "assistant" && hasToolCalls(msg)) return true;
    // Moonshot partial assistant messages are output prefixes, and an empty
    // prefix is valid when `name` supplies the constrained value.
    if (msg.role === "assistant" && msg.partial === true) return true;

    if (typeof msg.content === "string") return msg.content.trim() !== "";
    if (Array.isArray(msg.content)) {
      return msg.content.some((b) => (b.type === "text" && b.text?.trim()) || b.type !== "text");
    }
    return true;
  });

  // Remove empty tools array (some providers like QWEN reject it)
  if (body.tools && Array.isArray(body.tools) && body.tools.length === 0) {
    delete body.tools;
  }

  // Strip Claude-specific fields that OpenAI-compatible providers reject
  delete body.metadata;
  delete body.anthropic_version;
  // Codex clients send a top-level `client_metadata` object; OpenAI rejects it
  // with 400 "Unknown parameter: 'client_metadata'".
  delete body.client_metadata;
  // The canonical top-level `effort` is folded onto `reasoning_effort` / `reasoning.effort`
  // before translation (normalizeReasoningRequest); Chat Completions rejects the key itself
  // with 400 "Unknown parameter: 'effort'".
  delete body.effort;

  // Map max_output_tokens (from Vercel AI SDK) to max_tokens logic
  if (body.max_output_tokens !== undefined) {
    if (body.max_tokens === undefined) {
      body.max_tokens = body.max_output_tokens;
    }
    delete body.max_output_tokens;
  }

  // Normalize tools to OpenAI format (from Claude, Gemini, etc.)
  if (body.tools && Array.isArray(body.tools) && body.tools.length > 0) {
    body.tools = body.tools
      .map((tool) => {
        if (tool == null) throw invalidRequestError("Invalid request: tools holds a null entry.");
        // Already OpenAI format
        if (tool.type === "function" && tool.function) return tool;

        // Claude format: {name, description, input_schema}
        if (tool.name && (tool.input_schema || tool.description)) {
          return {
            type: "function",
            function: {
              name: tool.name,
              // Coerce: strict upstream validators (NVIDIA NIM, Codex) reject
              // non-string descriptions.
              description: String(tool.description ?? ""),
              parameters: tool.input_schema || { type: "object", properties: {} },
            },
          };
        }

        // Gemini format: {functionDeclarations: [{name, description, parameters}]}
        if (tool.functionDeclarations && Array.isArray(tool.functionDeclarations)) {
          return tool.functionDeclarations.map((fn) => ({
            type: "function",
            function: {
              name: fn.name,
              description: String(fn.description ?? ""),
              parameters: geminiFunctionParameters(fn) || { type: "object", properties: {} },
            },
          }));
        }

        return tool;
      })
      .flat();
  }

  // Normalize tool_choice to OpenAI format
  if (body.tool_choice && typeof body.tool_choice === "object") {
    const choice = body.tool_choice;
    // Claude format: {type: "auto|required-tool|tool", name?: "..."}
    if (choice.type === "auto") {
      body.tool_choice = "auto";
    } else if (choice.type === CLAUDE_TOOL_CHOICE_REQUIRED) {
      body.tool_choice = "required";
    } else if (choice.type === "tool" && choice.name) {
      body.tool_choice = { type: "function", function: { name: choice.name } };
    }
  }

  return body;
}

/**
 * Keep only the last `limit` cache_control breakpoints of an OpenAI-format body (tools first, then
 * the message parts in order) and drop the earlier ones. A gateway that relays the markers to
 * Anthropic as they are (OpenRouter) gets a 400 for more than 4. A later breakpoint covers a
 * longer prefix, so the later ones stay. Copy-on-write: the caller's objects are never changed.
 * Returns how many were dropped.
 */
export function limitOpenAICacheBreakpoints(body, limit = 4): number {
  if (!body || typeof body !== "object") return 0;
  const marked: Array<{ tool: number } | { message: number; part: number }> = [];
  // A null or false marker is no breakpoint (as countCacheBreakpoints in claudeHelper counts).
  const isMarked = (value) => !!value && typeof value === "object" && !!value.cache_control;
  if (Array.isArray(body.tools)) {
    body.tools.forEach((tool, index) => {
      if (isMarked(tool)) marked.push({ tool: index });
    });
  }
  if (Array.isArray(body.messages)) {
    body.messages.forEach((msg, index) => {
      if (!Array.isArray(msg?.content)) return;
      msg.content.forEach((part, partIndex) => {
        if (isMarked(part)) marked.push({ message: index, part: partIndex });
      });
    });
  }
  const excess = marked.length - limit;
  if (excess <= 0) return 0;
  const unmarked = (value) => {
    const { cache_control: _dropped, ...rest } = value;
    return rest;
  };
  let tools = null;
  const messages = new Map();
  for (const entry of marked.slice(0, excess)) {
    if ("tool" in entry) {
      tools ??= body.tools.slice();
      tools[entry.tool] = unmarked(tools[entry.tool]);
      continue;
    }
    let msg = messages.get(entry.message);
    if (!msg) {
      const original = body.messages[entry.message];
      msg = { ...original, content: original.content.slice() };
      messages.set(entry.message, msg);
    }
    msg.content[entry.part] = unmarked(msg.content[entry.part]);
  }
  if (tools) body.tools = tools;
  if (messages.size > 0) {
    body.messages = body.messages.map((msg, index) => messages.get(index) ?? msg);
  }
  return excess;
}
