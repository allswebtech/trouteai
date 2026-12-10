type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function copyToolCall(toolCall: unknown): unknown {
  if (!isRecord(toolCall)) return toolCall;
  const copy = { ...toolCall };
  if (isRecord(copy.function)) copy.function = { ...copy.function };
  return copy;
}

function copyMessage(message: unknown): unknown {
  if (!isRecord(message)) return message;
  const copy = { ...message };
  if (Array.isArray(copy.tool_calls)) copy.tool_calls = copy.tool_calls.map(copyToolCall);
  return copy;
}

/**
 * Give the translator its own message list, message objects and tool calls, so the in-place
 * edits it makes (tool call type, id and argument repair, result ids, content reassignments)
 * never reach the caller's body. A combo shares message objects between its targets (the body
 * copy per target is shallow), so an edit made for one target would change what the next one
 * gets. One level only: content blocks stay shared, so a pass that rewrites a block copies it
 * first (claudeHelper and toolCallHelper do). Messages without a `messages` list pass through.
 */
export function ownMessages<T>(body: T): T {
  if (!isRecord(body) || !Array.isArray(body.messages)) return body;
  return { ...body, messages: body.messages.map(copyMessage) } as T;
}
