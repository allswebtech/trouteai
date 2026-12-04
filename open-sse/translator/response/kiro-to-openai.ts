/**
 * Kiro to OpenAI Response Translator
 * Converts Kiro/AWS CodeWhisperer streaming events to OpenAI SSE format
 */
import { register } from "../registry.ts";
import { FORMATS } from "../formats.ts";
import { fallbackToolCallId } from "../helpers/toolCallHelper.ts";

/**
 * The executor's chunk with each tool call's name mapped back through `state.toolNameMap`
 * (truncated -> original); the same chunk when no name changes.
 */
function withOriginalToolNames(chunk, state) {
  const map = state?.toolNameMap;
  if (!(map instanceof Map) || map.size === 0) return chunk;
  let changed = false;
  const choices = chunk.choices.map((choice) => {
    const calls = choice?.delta?.tool_calls;
    if (!Array.isArray(calls)) return choice;
    const mapped = calls.map((call) => {
      const name = call?.function?.name;
      const original = typeof name === "string" ? map.get(name) : undefined;
      if (typeof original !== "string" || original === name) return call;
      changed = true;
      return { ...call, function: { ...call.function, name: original } };
    });
    return { ...choice, delta: { ...choice.delta, tool_calls: mapped } };
  });
  return changed ? { ...chunk, choices } : chunk;
}

/**
 * A non-streamed OpenAI body of a Kiro answer with each tool call's name mapped back through
 * `toolNameMap` (truncated -> original): the name a client sent, not the one shortened for Kiro.
 */
export function kiroOpenAIBodyWithOriginalToolNames(body, toolNameMap) {
  if (!(toolNameMap instanceof Map) || toolNameMap.size === 0) return body;
  if (!body || !Array.isArray(body.choices)) return body;
  let changed = false;
  const choices = body.choices.map((choice) => {
    const calls = choice?.message?.tool_calls;
    if (!Array.isArray(calls)) return choice;
    const mapped = calls.map((call) => {
      const name = call?.function?.name;
      const original = typeof name === "string" ? toolNameMap.get(name) : undefined;
      if (typeof original !== "string" || original === name) return call;
      changed = true;
      return { ...call, function: { ...call.function, name: original } };
    });
    return { ...choice, message: { ...choice.message, tool_calls: mapped } };
  });
  return changed ? { ...body, choices } : body;
}

/**
 * Parse Kiro SSE event and convert to OpenAI format
 * Kiro events: assistantResponseEvent, codeEvent, supplementaryWebLinksEvent, etc.
 */
export function convertKiroToOpenAI(chunk, state) {
  if (!chunk) return null;

  // An error inside the answer (the executor's `{error}` chunk: an EventStream exception, or an
  // answer cut off before Kiro's stop reason). The stream ends with this error in the client's
  // format (stream.ts flush, `inband`), not with a normal finish.
  if (chunk.error && typeof chunk.error === "object" && !chunk.choices) {
    const e = chunk.error;
    const status = Number(e.status);
    state.upstreamError = {
      status: status >= 400 && status <= 599 ? status : 502,
      type: typeof e.type === "string" ? e.type : "api_error",
      code: typeof e.code === "string" ? e.code : "kiro_stream_error",
      message: typeof e.message === "string" ? e.message : "Kiro stopped the answer",
      inband: true,
    };
    return null;
  }

  // If chunk is already in OpenAI format (from executor transform), return as-is, with a tool
  // name that was hash-truncated for Kiro (sanitizeKiroTools) given back as the client sent it.
  if (chunk.object === "chat.completion.chunk" && chunk.choices) {
    return withOriginalToolNames(chunk, state);
  }

  // Handle string chunk (raw SSE data)
  let data = chunk;
  if (typeof chunk === "string") {
    // Parse SSE format: event:xxx\ndata:xxx
    const lines = chunk.split("\n");
    let eventType = "";
    let eventData = "";

    for (const line of lines) {
      if (line.startsWith("event:")) {
        eventType = line.slice(6).trim();
      } else if (line.startsWith(":event-type:")) {
        eventType = line.slice(12).trim();
      } else if (line.startsWith("data:")) {
        eventData = line.slice(5).trim();
      } else if (line.startsWith(":content-type:")) {
        // Skip content-type header
      } else if (line.trim() && !line.startsWith(":")) {
        // Raw JSON data
        eventData = line.trim();
      }
    }

    if (!eventData) return null;

    try {
      data = JSON.parse(eventData);
      data._eventType = eventType;
    } catch {
      // Not JSON, might be raw text
      data = { text: eventData, _eventType: eventType };
    }
  }

  // Initialize state if needed
  if (!state.responseId) {
    state.responseId = `chatcmpl-${Date.now()}`;
    state.created = Math.floor(Date.now() / 1000);
    state.chunkIndex = 0;
  }

  const eventType = data._eventType || data.event || "";

  // Handle different Kiro event types
  if (eventType === "assistantResponseEvent" || data.assistantResponseEvent) {
    const content = data.assistantResponseEvent?.content || data.content || "";
    if (!content) return null;

    const openaiChunk = {
      id: state.responseId,
      object: "chat.completion.chunk",
      created: state.created,
      model: state.model || "kiro",
      choices: [
        {
          index: 0,
          delta: {
            ...(state.chunkIndex === 0 ? { role: "assistant" } : {}),
            content: content,
          },
          finish_reason: null,
        },
      ],
    };

    state.chunkIndex++;
    return openaiChunk;
  }

  // Handle reasoning/thinking events
  if (eventType === "reasoningContentEvent" || data.reasoningContentEvent) {
    const content = data.reasoningContentEvent?.content || data.content || "";
    if (!content) return null;

    const openaiChunk = {
      id: state.responseId,
      object: "chat.completion.chunk",
      created: state.created,
      model: state.model || "kiro",
      choices: [
        {
          index: 0,
          delta: {
            ...(state.chunkIndex === 0 ? { role: "assistant" } : {}),
            reasoning_content: content,
          },
          finish_reason: null,
        },
      ],
    };

    state.chunkIndex++;
    return openaiChunk;
  }

  // Handle tool use events
  if (eventType === "toolUseEvent" || data.toolUseEvent) {
    const toolUse = data.toolUseEvent || data;
    const toolCallId = toolUse.toolUseId || fallbackToolCallId();
    // Long tool names were hash-truncated for Kiro (sanitizeKiroTools).
    // Map the streamed name back to the original so the client sees the name
    // it sent. `state.toolNameMap` carries truncated → original entries.
    const rawName = toolUse.name || "";
    const toolName =
      state.toolNameMap instanceof Map ? state.toolNameMap.get(rawName) || rawName : rawName;
    const toolInput = toolUse.input || {};

    // Record that this stream produced tool calls so the terminal
    // event reports finish_reason: "tool_calls" instead of "stop" — otherwise
    // agent clients (Hermes) treat the tool-call turn as finished and break.
    state.sawToolUse = true;

    const openaiChunk = {
      id: state.responseId,
      object: "chat.completion.chunk",
      created: state.created,
      model: state.model || "kiro",
      choices: [
        {
          index: 0,
          delta: {
            ...(state.chunkIndex === 0 ? { role: "assistant" } : {}),
            tool_calls: [
              {
                index: 0,
                id: toolCallId,
                type: "function",
                function: {
                  name: toolName,
                  arguments: JSON.stringify(toolInput),
                },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    };

    state.chunkIndex++;
    return openaiChunk;
  }

  // Handle completion/done events
  if (eventType === "messageStopEvent" || eventType === "done" || data.messageStopEvent) {
    // If the stream produced tool calls, the terminal finish_reason must
    // be "tool_calls" (OpenAI semantics), not "stop".
    const finishReason = state.sawToolUse ? "tool_calls" : "stop";
    state.finishReason = finishReason; // Mark for usage injection in stream.js

    const openaiChunk: Record<string, unknown> = {
      id: state.responseId,
      object: "chat.completion.chunk",
      created: state.created,
      model: state.model || "kiro",
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: finishReason,
        },
      ],
    };

    // Include usage in final chunk if available
    if (state.usage && typeof state.usage === "object") {
      openaiChunk.usage = state.usage;
    }

    return openaiChunk;
  }

  // Handle usage events
  if (eventType === "usageEvent" || data.usageEvent) {
    const usage = data.usageEvent || data;
    if (usage && typeof usage === "object") {
      state.usage = {
        prompt_tokens: usage.inputTokens || 0,
        completion_tokens: usage.outputTokens || 0,
        total_tokens: (usage.inputTokens || 0) + (usage.outputTokens || 0),
      };
    }
    return null;
  }

  // Unknown event type - skip
  return null;
}

// Register translator
register(FORMATS.KIRO, FORMATS.OPENAI, null, convertKiroToOpenAI);
