// A Responses tool call can be held back: its arguments wait for output_item.done so null "omit
// this" values are cleaned first (toolArgsNeedNormalization), or the whole call waits because its
// name has not come yet (deferred). Some upstreams end the answer (response.completed /
// response.incomplete / response.done, or the stream just stops) before that output_item.done.
// The held call must still reach the client, once, before the finish chunk.
import { normalizeToolName, stripEmptyOptionalToolArgs } from "./pureHelpers.ts";

type Chunk = Record<string, unknown>;

function chunkHeader(state): Chunk {
  return {
    id: state.chatId || `chatcmpl-${Date.now()}`,
    object: "chat.completion.chunk",
    created: state.created || Math.floor(Date.now() / 1000),
    model: state.model || "gpt-4",
  };
}

function snapshotItem(output: unknown, callId: unknown): Record<string, unknown> | null {
  if (!Array.isArray(output) || !callId) return null;
  for (const item of output) {
    if (
      item &&
      typeof item === "object" &&
      item.type === "function_call" &&
      item.call_id === callId
    )
      return item;
  }
  return null;
}

/**
 * Sends the open held call, if there is one, and closes it the way output_item.done would.
 * The arguments come from the final snapshot's item with the same call_id when it has them
 * (`output` is `response.output` of the terminal event), otherwise from the buffered deltas.
 * Returns the chunks to send; empty when no call is held or the answer already finished.
 */
export function flushHeldToolCall(state, output?: unknown): Chunk[] {
  const deferred = state.currentToolCallDeferred === true;
  if (state.finishReasonSent || (!deferred && state.currentToolCallNeedsNormalization !== true)) {
    return [];
  }
  const callId = state.currentToolCallId;
  const snapshot = snapshotItem(output, callId);
  const buffered = state.currentToolCallArgsBuffer || "";
  const toolName = deferred ? normalizeToolName(snapshot?.name) : state.currentToolCallName;

  state.currentToolCallArgsBuffer = "";
  state.currentToolCallNeedsNormalization = false;
  state.currentToolCallDeferred = false;
  state.currentToolCallName = "";
  state.currentToolCallId = null;
  // A late output_item.done for this call must not send its arguments a second time.
  state.flushedHeldToolCallId = callId;
  // A deferred call that never got a name cannot be sent: it is dropped, as at output_item.done.
  if (!toolName) return [];

  const index = state.toolCallIndex;
  state.toolCallIndex = (state.toolCallIndex || 0) + 1;

  const snapshotArgs = snapshot?.arguments;
  const rawArgs =
    typeof snapshotArgs === "string"
      ? snapshotArgs.length > 0
        ? snapshotArgs
        : buffered
      : (snapshotArgs ?? buffered);
  const cleaned = stripEmptyOptionalToolArgs(rawArgs, toolName, state.toolSchemas?.get(toolName));
  const argsStr =
    cleaned == null ? "" : typeof cleaned === "string" ? cleaned : JSON.stringify(cleaned);

  const toolCall: Record<string, unknown> = { index, function: { arguments: argsStr } };
  if (deferred) {
    // The header was never sent for a deferred call: send id, type and name with the arguments.
    toolCall.id = callId;
    toolCall.type = "function";
    toolCall.function = { name: toolName, arguments: argsStr };
  } else if (!argsStr) {
    return [];
  }
  return [
    {
      ...chunkHeader(state),
      choices: [{ index: 0, delta: { tool_calls: [toolCall] }, finish_reason: null }],
    },
  ];
}
