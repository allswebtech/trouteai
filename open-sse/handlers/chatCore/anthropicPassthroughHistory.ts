// Claude -> Claude passthrough history hygiene for Anthropic's first-party API, which validates
// fields that third-party Claude-shape providers accept as they are.

import { redactPassthroughThinkingSignatures } from "./passthroughHelpers.ts";

type AnthropicMessage = { role?: unknown; content?: unknown };

// The id pattern Anthropic validates `server_tool_use.id` against.
const ANTHROPIC_SERVER_TOOL_USE_ID = /^srvtoolu_[a-zA-Z0-9_]+$/;

function isAnthropicServerToolUseId(id: unknown): boolean {
  return typeof id === "string" && ANTHROPIC_SERVER_TOOL_USE_ID.test(id);
}

/**
 * Drop `server_tool_use` blocks whose id Anthropic could never have issued, and every block that
 * points at one of them through `tool_use_id` (their `*_tool_result`).
 *
 * Providers that run their own built-in tools (z.ai / GLM `analyze_image`) answer with ids such
 * as `call_...`. In a mixed combo those blocks stay in the client's history, and once a later
 * turn goes to Anthropic every request answers 400 and the session cannot recover. The paired
 * result goes too, since an orphan result is refused as well; a message left with no content is
 * removed. Returns the same array when nothing has to go, and never changes its input.
 */
export function dropForeignServerToolUseBlocks(messages: unknown): unknown {
  if (!Array.isArray(messages)) return messages;

  const foreignIds = new Set<string>();
  let anyForeign = false;
  for (const message of messages as AnthropicMessage[]) {
    if (!message || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (!block || typeof block !== "object") continue;
      const { type, id } = block as { type?: unknown; id?: unknown };
      if (type !== "server_tool_use" || isAnthropicServerToolUseId(id)) continue;
      anyForeign = true;
      if (typeof id === "string" && id) foreignIds.add(id);
    }
  }
  if (!anyForeign) return messages;

  const isForeignBlock = (block: unknown): boolean => {
    if (!block || typeof block !== "object") return false;
    const { type, id, tool_use_id } = block as {
      type?: unknown;
      id?: unknown;
      tool_use_id?: unknown;
    };
    if (type === "server_tool_use") return !isAnthropicServerToolUseId(id);
    return typeof tool_use_id === "string" && foreignIds.has(tool_use_id);
  };

  let changed = false;
  const kept: unknown[] = [];
  for (const message of messages as AnthropicMessage[]) {
    if (!message || !Array.isArray(message.content) || !message.content.some(isForeignBlock)) {
      kept.push(message);
      continue;
    }
    changed = true;
    const content = message.content.filter((block) => !isForeignBlock(block));
    if (content.length > 0) kept.push({ ...message, content });
  }
  return changed ? kept : messages;
}

/**
 * Sanitize the history of a pure Claude passthrough request bound for Anthropic's first-party
 * API: unsigned thinking blocks and foreign `server_tool_use` ids.
 */
export function sanitizeAnthropicPassthroughHistory(messages: unknown): unknown {
  return dropForeignServerToolUseBlocks(redactPassthroughThinkingSignatures(messages));
}
