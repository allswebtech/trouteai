import { claimToolCallSlot, type ToolCallSlot } from "../../helpers/toolResultOrder.ts";
import { unpairedResultAsUserContent } from "../../helpers/claudeHelper.ts";

type ClaudeContentBlock = Record<string, unknown>;
type ClaudeMessage = {
  role: string;
  content: ClaudeContentBlock[];
};

// Anthropic requires each user tool_result turn to immediately follow the
// assistant turn containing the matching tool_use. OpenAI-compatible clients can
// send intervening user text before a later role:"tool" message, so repair the
// ordering here. A result that answers no call (its call was compacted away, or it repeats
// one) stays where it was as labelled user content, its text, images and documents as they
// are, so the model keeps what the tool returned (never a serialized block with base64 data).
export function enforceToolResultAdjacency(messages: ClaudeMessage[]): ClaudeMessage[] {
  const slotsByToolUseId = indexAssistantToolUses(messages);
  const resultsByAssistant = new Map<ClaudeMessage, ClaudeContentBlock[]>();
  const strippedMessages: ClaudeMessage[] = [];

  messages.forEach((msg, position) => {
    stripAndCollectToolResults(
      msg,
      position,
      slotsByToolUseId,
      resultsByAssistant,
      strippedMessages
    );
  });

  return insertAdjacentToolResults(strippedMessages, resultsByAssistant);
}

// A tool_use id is only unique within one assistant turn (agent sessions reuse ids across
// turns), so every occurrence is kept and each tool_result claims its own turn's call.
function indexAssistantToolUses(
  messages: ClaudeMessage[]
): Map<string, ToolCallSlot<ClaudeMessage>[]> {
  const slotsByToolUseId = new Map<string, ToolCallSlot<ClaudeMessage>[]>();
  messages.forEach((msg, position) => {
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) return;
    for (const block of msg.content) {
      if (block.type !== "tool_use" || !block.id) continue;
      const id = String(block.id);
      const slot = { owner: msg, position, answered: false };
      const slots = slotsByToolUseId.get(id);
      if (slots) slots.push(slot);
      else slotsByToolUseId.set(id, [slot]);
    }
  });
  return slotsByToolUseId;
}

function stripAndCollectToolResults(
  msg: ClaudeMessage,
  position: number,
  slotsByToolUseId: Map<string, ToolCallSlot<ClaudeMessage>[]>,
  resultsByAssistant: Map<ClaudeMessage, ClaudeContentBlock[]>,
  strippedMessages: ClaudeMessage[]
): void {
  if (msg.role !== "user" || !Array.isArray(msg.content)) {
    strippedMessages.push(msg);
    return;
  }

  const remainingBlocks: ClaudeContentBlock[] = [];
  for (const block of msg.content) {
    if (block.type !== "tool_result") {
      remainingBlocks.push(block);
    } else if (!collectMatchedToolResult(block, position, slotsByToolUseId, resultsByAssistant)) {
      remainingBlocks.push(...unpairedResultAsUserContent(block));
    }
  }

  if (remainingBlocks.length > 0) {
    strippedMessages.push({ ...msg, content: remainingBlocks });
  }
}

function collectMatchedToolResult(
  block: ClaudeContentBlock,
  position: number,
  slotsByToolUseId: Map<string, ToolCallSlot<ClaudeMessage>[]>,
  resultsByAssistant: Map<ClaudeMessage, ClaudeContentBlock[]>
): boolean {
  const toolUseId = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
  const slot = toolUseId ? claimToolCallSlot(slotsByToolUseId.get(toolUseId), position) : undefined;
  if (!slot) return false;

  const grouped = resultsByAssistant.get(slot.owner) ?? [];
  if (grouped.some((toolResult) => toolResult.tool_use_id === toolUseId)) return false;

  grouped.push(block);
  resultsByAssistant.set(slot.owner, grouped);
  return true;
}

function insertAdjacentToolResults(
  messages: ClaudeMessage[],
  resultsByAssistant: Map<ClaudeMessage, ClaudeContentBlock[]>
): ClaudeMessage[] {
  const reordered: ClaudeMessage[] = [];
  for (const msg of messages) {
    reordered.push(msg);
    const adjacentResults = orderedResultsForAssistant(msg, resultsByAssistant);
    if (adjacentResults.length > 0) reordered.push({ role: "user", content: adjacentResults });
  }
  return reordered;
}

function orderedResultsForAssistant(
  msg: ClaudeMessage,
  resultsByAssistant: Map<ClaudeMessage, ClaudeContentBlock[]>
): ClaudeContentBlock[] {
  if (msg.role !== "assistant" || !Array.isArray(msg.content)) return [];

  const grouped = resultsByAssistant.get(msg) ?? [];
  return msg.content.flatMap((block) => {
    if (block.type !== "tool_use" || !block.id) return [];
    return grouped.filter((toolResult) => toolResult.tool_use_id === String(block.id));
  });
}
