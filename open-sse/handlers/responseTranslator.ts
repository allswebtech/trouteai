import { randomUUID } from "node:crypto";
import { FORMATS } from "../translator/formats.ts";
import { declaredToolNames, restoreClaudeToolName } from "../translator/helpers/claudeToolName.ts";
import {
  applyToolCallShimToBuffer,
  findToolCallSchema,
  hasToolCallShim,
} from "../translator/helpers/toolCallShim.ts";
import { caseInsensitiveToolNameLookup } from "../translator/helpers/toolCallHelper.ts";
import {
  buildGeminiThoughtSignatureKey,
  storeGeminiThoughtSignature,
} from "../services/geminiThoughtSignatureStore.ts";
import {
  convertFinishReason,
  normalizeOpenAICompatibleFinishReasonString,
  toClaudeMessageId,
} from "../utils/finishReason.ts";
import { containsTextualToolCallMarker } from "../utils/textualToolCall.ts";
import { getAnyReasoningValue } from "../utils/reasoningFields.ts";
import { newResponseId } from "../utils/responseId.ts";
import { claudeCacheFields, readCacheFigures } from "../utils/cacheReport.ts";
import { stripEmptyOptionalToolArgs } from "../translator/response/openai-responses/pureHelpers.ts";
import { matchTextualToolCall } from "./sseParser/geminiResponse.ts";
import { stripGeminiPlaceholderArgs } from "../translator/helpers/geminiPlaceholderArgs.ts";
import { cacheCreationInPrompt } from "../translator/helpers/usageCacheWrite.ts";
import { stripObfuscationZeroWidth } from "../utils/zeroWidth.ts";

type JsonRecord = Record<string, unknown>;

// Claude stop_reason -> OpenAI finish_reason. An unknown value reads as a normal stop.
const CLAUDE_STOP_TO_OPENAI_FINISH: Record<string, string> = Object.assign(Object.create(null), {
  end_turn: "stop",
  stop_sequence: "stop",
  pause_turn: "stop",
  tool_use: "tool_calls",
  max_tokens: "length",
  model_context_window_exceeded: "length",
  refusal: "content_filter",
});

function toRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function toString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function toNumber(value: unknown, fallback = 0): number {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim().length > 0
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(parsed) ? parsed : fallback;
}

function firstPositiveNumber(...values: unknown[]): number {
  for (const value of values) {
    const parsed = toNumber(value, 0);
    if (parsed > 0) {
      return parsed;
    }
  }
  return 0;
}

function normalizeToolCallArgs(args: unknown): unknown {
  if (typeof args !== "string") return args;
  const trimmed = args.trim();
  if (!trimmed || !(trimmed.startsWith("{") || trimmed.startsWith("["))) return args;
  try {
    return JSON.parse(trimmed);
  } catch {
    return args;
  }
}

function parseTextualToolCall(text: unknown): { name: string; args: unknown } | null {
  if (typeof text !== "string") return null;

  // Gemini/Antigravity sometimes imitates the request-side fallback with small
  // variations, e.g. a leading "(empty)" marker or zero-width chars inserted
  // into argument strings. Normalize those variants before parsing so the
  // response is still surfaced as a structured OpenAI tool call.
  // One linear pass (the old expression backtracked over long runs of spaces in an answer).
  const normalized = stripObfuscationZeroWidth(text);
  const match = matchTextualToolCall(normalized);
  if (!match) return null;
  const name = match.name;
  const rawArgs = match.rawArgs;
  if (!name || !rawArgs) return null;
  try {
    let args = JSON.parse(rawArgs);
    if (typeof args === "string") {
      const trimmed = args.trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        args = JSON.parse(trimmed);
      }
    }
    if (args && typeof args === "object" && !Array.isArray(args)) {
      return { name, args };
    }
  } catch {}
  return null;
}

function extractMessageOutputText(item: JsonRecord): string {
  if (!Array.isArray(item.content)) return "";
  let text = "";
  for (const part of item.content) {
    if (!part || typeof part !== "object") continue;
    const partObj = toRecord(part);
    if (partObj.type === "output_text" && typeof partObj.text === "string") {
      text += partObj.text;
    }
  }
  return text;
}

/**
 * Pick the last non-empty message output text from Responses API output.
 * Falls back to the last message item even when all message texts are empty.
 */
function findBestMessageText(output: unknown[]): {
  text: string;
  selectedMessageIndex: number;
  messageItems: JsonRecord[];
} {
  const messageItems = output
    .map((item) => toRecord(item))
    .filter((item) => item.type === "message" && Array.isArray(item.content));

  for (let i = messageItems.length - 1; i >= 0; i -= 1) {
    const text = extractMessageOutputText(messageItems[i]);
    if (text.trim().length > 0) {
      return { text, selectedMessageIndex: i, messageItems };
    }
  }

  if (messageItems.length > 0) {
    const lastIndex = messageItems.length - 1;
    return {
      text: extractMessageOutputText(messageItems[lastIndex]),
      selectedMessageIndex: lastIndex,
      messageItems,
    };
  }

  return { text: "", selectedMessageIndex: -1, messageItems: [] };
}

/**
 * Translate non-streaming response to OpenAI format
 * Handles different provider response formats (Gemini, Claude, etc.)
 *
 * @param toolNameMap - Optional Map<prefixedName, originalName> for Claude OAuth tool name stripping
 * @param toolSchemas - Optional Map<toolName, parameters schema> of the request's tools, so tool
 *   arguments a model sent as JSON in a string are decoded for a Claude client, and optional
 *   arguments are cleaned up as on the streamed answer
 * @param signatureNamespace - Where a Gemini thought signature of a tool call is stored: the
 *   connection scoped by model family, as the streamed answer stores it, so the next request's
 *   lookup finds it (null: the bare call id, which a namespaced lookup never reads)
 */
export function translateNonStreamingResponse(
  responseBody: unknown,
  targetFormat: string,
  sourceFormat: string,
  toolNameMap?: Map<string, string> | null,
  toolSchemas?: Map<string, JsonRecord> | null,
  signatureNamespace: string | null = null
): unknown {
  // If already in source format, return as-is
  if (targetFormat === sourceFormat) {
    return responseBody;
  }

  let intermediateOpenAI = responseBody;

  // Handle OpenAI Responses API format
  if (targetFormat === FORMATS.OPENAI_RESPONSES) {
    const responseRoot = toRecord(responseBody);
    const response =
      responseRoot.object === "response"
        ? responseRoot
        : toRecord(responseRoot.response ?? responseRoot);
    const output = Array.isArray(response.output) ? response.output : [];
    const usage = toRecord(response.usage ?? responseRoot.usage);

    const messageSelection = findBestMessageText(output);
    let textContent = messageSelection.text;
    let reasoningContent = "";
    const toolCalls: JsonRecord[] = [];

    for (const item of output) {
      if (!item || typeof item !== "object") continue;
      const itemObj = toRecord(item);

      if (itemObj.type === "message" && Array.isArray(itemObj.content)) {
        for (const part of itemObj.content) {
          if (!part || typeof part !== "object") continue;
          const partObj = toRecord(part);
          if (partObj.type === "summary_text" && typeof partObj.text === "string") {
            reasoningContent += partObj.text;
          }
        }
      } else if (itemObj.type === "reasoning" && Array.isArray(itemObj.summary)) {
        for (const part of itemObj.summary) {
          const partObj = toRecord(part);
          if (partObj.type === "summary_text" && typeof partObj.text === "string") {
            reasoningContent += partObj.text;
          }
        }
      } else if (itemObj.type === "function_call") {
        const callId =
          toString(itemObj.call_id) ||
          toString(itemObj.id) ||
          `call_${Date.now()}_${toolCalls.length}`;
        let argsToEmit = itemObj.arguments;
        const toolSchema = toolSchemas?.get(toString(itemObj.name));
        if (toolSchema) {
          // The same cleanup as the streamed answer: null "omit this" values, schema defaults
          // and empty optional values are removed before the client sees them.
          argsToEmit = stripEmptyOptionalToolArgs(argsToEmit, toString(itemObj.name), toolSchema);
        }
        if (argsToEmit != null && typeof argsToEmit === "object" && !Array.isArray(argsToEmit)) {
          const cleaned: JsonRecord = { ...(argsToEmit as JsonRecord) };
          for (const [k, v] of Object.entries(cleaned)) {
            if (v === "" || (Array.isArray(v) && v.length === 0)) delete cleaned[k];
          }
          argsToEmit = cleaned;
        }

        const fnArgs =
          typeof argsToEmit === "string" ? argsToEmit : JSON.stringify(argsToEmit || {});
        const rawName = toString(itemObj.name);
        // Strip Claude OAuth proxy_ prefix using toolNameMap
        const resolvedName = caseInsensitiveToolNameLookup(rawName, toolNameMap) ?? rawName;
        toolCalls.push({
          id: callId,
          type: "function",
          function: {
            name: resolvedName,
            arguments: fnArgs,
          },
        });
      }
    }

    const message: JsonRecord = { role: "assistant" };
    if (textContent) {
      message.content = textContent;
    }
    if (reasoningContent) {
      message.reasoning_content = reasoningContent;
    }
    if (toolCalls.length > 0) {
      message.tool_calls = toolCalls;
    }
    if (message.content === undefined) {
      message.content = "";
    }

    if (process.env.DEBUG_RESPONSES_SSE_TO_JSON === "true") {
      console.log(
        `[ResponsesSSE] ${output.length} output items, ${messageSelection.messageItems.length} message items`
      );
      messageSelection.messageItems.forEach((item, idx) => {
        const textLen = extractMessageOutputText(item).length;
        console.log(`  [${idx}] text length: ${textLen}`);
      });
      console.log(`  → Selected message index: ${messageSelection.selectedMessageIndex}`);
      console.log(`  → Final text content length: ${textContent.length}`);
    }

    const createdAt = toNumber(response.created_at, Math.floor(Date.now() / 1000));
    const model = toString(response.model || responseRoot.model, "openai-responses");
    // An answer the upstream cut (`incomplete`: max_output_tokens or the content filter) ends
    // "length" or "content_filter", never a clean "stop": a client would take half an answer
    // for a whole one. Tool calls still win when the answer carries them.
    const incompleteReason =
      response.status === "incomplete" ? toRecord(response.incomplete_details).reason : undefined;
    const finishReason =
      toolCalls.length > 0
        ? "tool_calls"
        : response.status === "incomplete"
          ? incompleteReason === "content_filter"
            ? "content_filter"
            : "length"
          : "stop";

    const result: JsonRecord = {
      id: `chatcmpl-${toString(response.id, String(Date.now()))}`,
      object: "chat.completion",
      created: createdAt,
      model,
      choices: [
        {
          index: 0,
          message,
          finish_reason: finishReason,
        },
      ],
    };

    if (Object.keys(usage).length > 0) {
      const inputTokens = toNumber(usage.input_tokens, 0);
      const outputTokens = toNumber(usage.output_tokens, 0);
      const inputTokensDetails = toRecord(usage.input_tokens_details);
      const outputTokensDetails = toRecord(usage.output_tokens_details);
      const promptTokensDetails = toRecord(usage.prompt_tokens_details);
      const completionTokensDetails = toRecord(usage.completion_tokens_details);
      // An explicit cached_tokens: 0 is a fact (nothing was read from the cache) and is passed
      // on; only a missing figure stays missing.
      const reportedCachedInputTokens = readCacheFigures(usage).read;
      const cachedInputTokens = firstPositiveNumber(
        inputTokensDetails.cached_tokens,
        promptTokensDetails.cached_tokens,
        usage.cache_read_input_tokens
      );
      const cacheCreationInputTokens = firstPositiveNumber(
        inputTokensDetails.cache_creation_tokens,
        promptTokensDetails.cache_creation_tokens,
        usage.cache_creation_input_tokens
      );
      const reasoningTokens = firstPositiveNumber(
        outputTokensDetails.reasoning_tokens,
        completionTokensDetails.reasoning_tokens,
        usage.reasoning_tokens
      );

      result.usage = {
        prompt_tokens: inputTokens,
        completion_tokens: outputTokens,
        total_tokens: inputTokens + outputTokens,
      };

      if (reasoningTokens > 0) {
        (result.usage as JsonRecord).completion_tokens_details = {
          reasoning_tokens: reasoningTokens,
        };
      }
      if (
        reportedCachedInputTokens !== null ||
        cachedInputTokens > 0 ||
        cacheCreationInputTokens > 0
      ) {
        (result.usage as JsonRecord).prompt_tokens_details = {};
        const promptDetails = (result.usage as JsonRecord).prompt_tokens_details as JsonRecord;
        if (cachedInputTokens > 0 || reportedCachedInputTokens !== null) {
          promptDetails.cached_tokens = cachedInputTokens;
        }
        if (cacheCreationInputTokens > 0) {
          promptDetails.cache_creation_tokens = cacheCreationInputTokens;
        }
      }
    }

    intermediateOpenAI = result;
  }

  // Handle Gemini/Antigravity format
  else if (targetFormat === FORMATS.GEMINI || targetFormat === FORMATS.ANTIGRAVITY) {
    const root = toRecord(responseBody);
    const response = toRecord(root.response ?? root);
    const candidates = Array.isArray(response.candidates) ? response.candidates : [];
    const usage = toRecord(response.usageMetadata ?? root.usageMetadata);
    const promptFeedback = toRecord(response.promptFeedback ?? root.promptFeedback);
    if (candidates.length > 0 || Object.keys(promptFeedback).length > 0) {
      const createdMs = Date.parse(toString(response.createTime));
      const created = Number.isFinite(createdMs)
        ? Math.floor(createdMs / 1000)
        : Math.floor(Date.now() / 1000);

      const choices =
        candidates.length > 0
          ? candidates.map((candidateValue, index) => {
              const candidate = toRecord(candidateValue);
              const content = toRecord(candidate.content);

              let textContent = "";
              const contentParts: JsonRecord[] = [];
              const toolCalls: JsonRecord[] = [];
              let reasoningContent = "";
              let pendingThoughtSignature = "";

              if (Array.isArray(content.parts)) {
                for (const part of content.parts) {
                  const partObj = toRecord(part);
                  if (partObj.thought === true && typeof partObj.text === "string") {
                    reasoningContent += partObj.text;
                    continue;
                  }

                  // Capture thoughtSignature from thinking parts (Gemini thinking models)
                  // so it can be stored alongside any subsequent functionCall part.
                  const partThoughtSig = toString(
                    partObj.thoughtSignature ?? partObj.thought_signature
                  );
                  if (partThoughtSig) {
                    pendingThoughtSignature = partThoughtSig;
                  }

                  if (typeof partObj.text === "string") {
                    const textualToolCall = parseTextualToolCall(partObj.text);
                    if (textualToolCall) {
                      const toolCallId = `call_${toString(textualToolCall.name, "unknown")}_${Date.now()}_${toolCalls.length}`;
                      toolCalls.push({
                        id: toolCallId,
                        type: "function",
                        function: {
                          name: textualToolCall.name,
                          arguments: JSON.stringify(textualToolCall.args || {}),
                        },
                      });
                    } else if (!containsTextualToolCallMarker(partObj.text)) {
                      textContent += partObj.text;
                      contentParts.push({ type: "text", text: partObj.text });
                    }
                  }

                  const inlineData = toRecord(partObj.inlineData ?? partObj.inline_data);
                  if (typeof inlineData.data === "string" && inlineData.data.length > 0) {
                    const mimeType = toString(
                      inlineData.mimeType ?? inlineData.mime_type,
                      "image/png"
                    );
                    contentParts.push({
                      type: "image_url",
                      image_url: { url: `data:${mimeType};base64,${inlineData.data}` },
                    });
                  }

                  if (partObj.functionCall) {
                    const fn = toRecord(partObj.functionCall);
                    const rawName = toString(fn.name);
                    const restoredName =
                      caseInsensitiveToolNameLookup(rawName, toolNameMap) ?? rawName;
                    const nativeId = toString(fn.id);
                    const toolCallId =
                      nativeId.length > 0
                        ? nativeId
                        : `call_${toString(restoredName, "unknown")}_${Date.now()}_${toolCalls.length}`;

                    // Persist the thought signature so openai-to-gemini can
                    // resolve it on the next turn. Use the part-level field
                    // (part.thoughtSignature) and fall back to any signature
                    // captured from an earlier thinking-only part.
                    const sig = partThoughtSig || pendingThoughtSignature;
                    if (sig) {
                      const sigKey = buildGeminiThoughtSignatureKey(signatureNamespace, toolCallId);
                      storeGeminiThoughtSignature(sigKey, sig);
                    }

                    toolCalls.push({
                      id: toolCallId,
                      type: "function",
                      function: {
                        name: restoredName,
                        arguments: JSON.stringify(
                          stripGeminiPlaceholderArgs(
                            restoredName,
                            normalizeToolCallArgs(fn.args || {}),
                            toolSchemas,
                            rawName
                          )
                        ),
                      },
                    });
                  }
                }
              }

              const message: JsonRecord = { role: "assistant" };
              if (contentParts.length === 1 && contentParts[0].type === "text") {
                message.content = contentParts[0].text;
              } else if (contentParts.length > 0) {
                message.content = contentParts;
              } else if (textContent) {
                message.content = textContent;
              }
              if (reasoningContent) {
                message.reasoning_content = reasoningContent;
              }
              if (toolCalls.length > 0) {
                message.tool_calls = toolCalls;
              }
              if (!message.content && !message.tool_calls) {
                message.content = "";
              }

              let finishReason = normalizeOpenAICompatibleFinishReasonString(
                toString(candidate.finishReason, "stop")
              );
              if (finishReason === "stop" && toolCalls.length > 0) {
                finishReason = "tool_calls";
              }

              return {
                index,
                message,
                finish_reason: finishReason,
              };
            })
          : [
              {
                index: 0,
                message: { role: "assistant", content: "" },
                finish_reason: "content_filter",
              },
            ];

      const result: JsonRecord = {
        id: `chatcmpl-${toString(response.responseId, String(Date.now()))}`,
        object: "chat.completion",
        created,
        model: toString(response.modelVersion, "gemini"),
        choices,
      };

      if (Object.keys(usage).length > 0) {
        const promptTokens = toNumber(usage.promptTokenCount, 0);
        const reasoningTokens = toNumber(usage.thoughtsTokenCount, 0);
        const completionTokens = toNumber(usage.candidatesTokenCount, 0) + reasoningTokens;

        result.usage = {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: toNumber(usage.totalTokenCount, 0),
        };
        if (reasoningTokens > 0) {
          (result.usage as JsonRecord).completion_tokens_details = {
            reasoning_tokens: reasoningTokens,
          };
        }
        if (toNumber(usage.cachedContentTokenCount, 0) > 0) {
          (result.usage as JsonRecord).prompt_tokens_details = {
            cached_tokens: toNumber(usage.cachedContentTokenCount, 0),
          };
        }
      }

      intermediateOpenAI = result;
    }
  }

  // Handle Claude format
  else if (targetFormat === FORMATS.CLAUDE) {
    const root = toRecord(responseBody);
    const contentBlocks = Array.isArray(root.content) ? root.content : [];
    // An answer with no content blocks (a refusal, or one cut at max_tokens before any block)
    // is still an answer: it gets translated so the client sees its finish reason.
    if (contentBlocks.length > 0 || (root.stop_reason != null && root.stop_reason !== "")) {
      let textContent = "";
      let thinkingContent = "";
      const toolCalls: JsonRecord[] = [];

      for (const block of contentBlocks) {
        const blockObj = toRecord(block);
        if (blockObj.type === "text") {
          textContent += toString(blockObj.text);
        } else if (blockObj.type === "thinking") {
          thinkingContent += toString(blockObj.thinking);
        } else if (blockObj.type === "tool_use") {
          const rawName = toString(blockObj.name);
          const strippedName = caseInsensitiveToolNameLookup(rawName, toolNameMap) ?? rawName;
          toolCalls.push({
            id: toString(blockObj.id, `call_${Date.now()}_${toolCalls.length}`),
            type: "function",
            function: {
              name: strippedName,
              arguments: JSON.stringify(blockObj.input || {}),
            },
          });
        }
      }

      const message: JsonRecord = { role: "assistant" };
      if (textContent) {
        message.content = textContent;
      }
      if (thinkingContent) {
        message.reasoning_content = thinkingContent;
      }
      if (toolCalls.length > 0) {
        message.tool_calls = toolCalls;
      }
      if (message.content === undefined) {
        message.content = "";
      }

      // The same mapping as the streamed Claude -> OpenAI path, so a client in another format
      // (Gemini: MAX_TOKENS, SAFETY) sees why the answer stopped instead of a raw Claude value;
      // a cut answer (max_tokens, model_context_window_exceeded) is "length" for Chat clients.
      const finishReason =
        CLAUDE_STOP_TO_OPENAI_FINISH[toString(root.stop_reason, "end_turn")] ?? "stop";

      const result: JsonRecord = {
        id: `chatcmpl-${toString(root.id, String(Date.now()))}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: toString(root.model, "claude"),
        choices: [
          {
            index: 0,
            message,
            finish_reason: finishReason,
          },
        ],
      };

      const usage = toRecord(root.usage);
      if (Object.keys(usage).length > 0) {
        // Mirror the streaming translator's usage contract:
        // cache_read folds into prompt_tokens (it is billed prompt input);
        // cache_creation stays out of prompt_tokens and is exposed via
        // prompt_tokens_details, alongside cached_tokens (OpenAI field name).
        const cachedTokens = toNumber(usage.cache_read_input_tokens, 0);
        const cacheCreationTokens = toNumber(usage.cache_creation_input_tokens, 0);
        const promptTokens = toNumber(usage.input_tokens, 0) + cachedTokens;
        const completionTokens = toNumber(usage.output_tokens, 0);
        const usageOut: JsonRecord = {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        };
        if (cachedTokens > 0 || cacheCreationTokens > 0) {
          const details: JsonRecord = {};
          if (cachedTokens > 0) details.cached_tokens = cachedTokens;
          if (cacheCreationTokens > 0) {
            details.cache_creation_tokens = cacheCreationTokens;
            // prompt_tokens above leaves the write out; say so for a later step back to Claude.
            details.cache_creation_in_prompt = false;
          }
          usageOut.prompt_tokens_details = details;
        }
        result.usage = usageOut;
      }

      intermediateOpenAI = result;
    }
  }

  // Phase 3: Translate from OpenAI back to Client Source format
  if (sourceFormat === FORMATS.CLAUDE && sourceFormat !== targetFormat) {
    return convertOpenAINonStreamingToClaude(toRecord(intermediateOpenAI), toolSchemas);
  }

  // Gemini-family clients (Gemini, Antigravity): the streaming SSE path already
  // projects OpenAI chunks into the `{ response: { candidates: [...] } }` envelope
  // via the registered FORMATS.OPENAI -> FORMATS.ANTIGRAVITY translator
  // (translator/response/openai-to-antigravity.ts), but this non-streaming path had
  // no equivalent back-conversion step — it silently returned the raw OpenAI
  // chat.completion shape (leaking `choices[]`/`tool_calls` instead of
  // `candidates[]`/`functionCall`) to any non-streaming Gemini/Antigravity client.
  if (
    (sourceFormat === FORMATS.GEMINI || sourceFormat === FORMATS.ANTIGRAVITY) &&
    sourceFormat !== targetFormat
  ) {
    return convertOpenAINonStreamingToGeminiFamily(toRecord(intermediateOpenAI));
  }

  // Return intermediateOpenAI (which is either the raw response if unknown targetFormat, or an OpenAI compatible payload)
  return intermediateOpenAI;
}

/**
 * Resolve reasoning/thinking text off a non-streaming OpenAI-format message object.
 * Delegates to the shared reasoning-field resolver (`open-sse/utils/reasoningFields.ts`)
 * so every reasoning alias — DeepSeek-style `reasoning_content`, the OpenRouter/StepFun
 * `reasoning` string, GitHub Copilot's `reasoning_text`, `thinking`/`thought`, and
 * `reasoning_details[]` (array of { text | content }) — is read from one place instead
 * of a divergent local copy. Mirrors the streaming translator's fallback chain in
 * open-sse/translator/response/openai-to-claude.ts.
 */
function resolveReasoningText(messageObj: JsonRecord): string {
  return getAnyReasoningValue(messageObj);
}

/**
 * Helper to convert an OpenAI chat.completion JSON object to Claude format for non-streaming.
 */
function convertOpenAINonStreamingToClaude(
  openaiResponse: JsonRecord,
  toolSchemas?: Map<string, JsonRecord> | null
): JsonRecord {
  const choices = openaiResponse.choices as unknown[] | undefined;
  const isChoicesArray = Array.isArray(choices);
  if (!isChoicesArray && openaiResponse.object !== "chat.completion") {
    return openaiResponse; // If it doesn't look like OpenAI, return as-is
  }

  const choice = isChoicesArray ? choices[0] : null;
  const choiceObj = choice ? toRecord(choice) : {};
  const messageObj = choiceObj.message ? toRecord(choiceObj.message) : {};

  const content: JsonRecord[] = [];

  for (const data of Array.isArray(messageObj.reasoning_redacted)
    ? messageObj.reasoning_redacted
    : []) {
    if (typeof data === "string" && data) content.push({ type: "redacted_thinking", data });
  }
  const reasoningText = resolveReasoningText(messageObj);
  if (reasoningText) {
    const signature =
      typeof messageObj.reasoning_signature === "string" ? messageObj.reasoning_signature : "";
    // Strict Claude clients expect a signature field on every thinking block; "" when the
    // upstream gave none (a replay drops such a block, as it was never issued by Anthropic).
    content.push({ type: "thinking", thinking: reasoningText, signature });
  }

  // Text block only when there is text; a placeholder only when nothing else is returned.
  const hasToolCalls = Array.isArray(messageObj.tool_calls) && messageObj.tool_calls.length > 0;
  const resolvedText =
    messageObj.content !== undefined && messageObj.content !== null
      ? toString(messageObj.content)
      : "";
  // A refusal has no content in the Messages API; the placeholder is only for an empty answer.
  const refused = choiceObj.finish_reason === "content_filter";
  if (resolvedText) {
    content.push({ type: "text", text: resolvedText });
  } else if (!hasToolCalls && !reasoningText && !refused) {
    content.push({ type: "text", text: "(empty response)" });
  }

  if (Array.isArray(messageObj.tool_calls)) {
    const declared = declaredToolNames(toolSchemas);
    for (const tool of messageObj.tool_calls) {
      const toolObj = toRecord(tool);
      const fn = toRecord(toolObj.function);
      // The spelling the request declared ("bash" back as "Bash"), as on the streamed path.
      const name = restoreClaudeToolName(toString(fn.name), declared);
      content.push({
        type: "tool_use",
        // A call without an id gets a random one: a timestamp gives two calls the same id.
        id: toString(toolObj.id) || `toolu_${randomUUID().replace(/-/g, "")}`,
        name,
        input: parseToolUseInput(name, fn.arguments, findToolCallSchema(name, toolSchemas)),
      });
    }
  }

  const stopReason =
    choiceObj.finish_reason == null
      ? hasToolCalls
        ? "tool_use"
        : "end_turn"
      : convertFinishReason(toString(choiceObj.finish_reason));

  // OpenAI prompt_tokens includes cached tokens; Claude reports them separately.
  const usageSrc = toRecord(openaiResponse.usage);
  const promptTokens = toNumber(usageSrc.prompt_tokens, 0);
  // The cache figures in whatever shape the upstream reported them; null when it reported none
  // (the Messages API's own form for "not known", never a 0 that reads as a fact).
  const cacheFields = claudeCacheFields(usageSrc);
  const cacheRead = cacheFields.cache_read_input_tokens ?? 0;
  const cacheCreate = cacheFields.cache_creation_input_tokens ?? 0;
  const claudeUsage: JsonRecord = {
    input_tokens: Math.max(
      0,
      promptTokens - cacheRead - (cacheCreationInPrompt(usageSrc) ? cacheCreate : 0)
    ),
    output_tokens: toNumber(usageSrc.completion_tokens, 0),
    ...cacheFields,
  };

  // A stop sequence that ended the answer (reported by the upstream step on the choice).
  const stopSequence =
    typeof choiceObj.stop_sequence === "string" && stopReason === "end_turn"
      ? choiceObj.stop_sequence
      : null;
  // Anthropic: an object on a refusal (category / explanation may be null), else null.
  const stopDetails =
    stopSequence === null && stopReason === "refusal"
      ? choiceObj.stop_details && typeof choiceObj.stop_details === "object"
        ? choiceObj.stop_details
        : { type: "refusal", category: null, explanation: null }
      : null;

  const claudeResponse: JsonRecord = {
    id: toClaudeMessageId(openaiResponse.id),
    type: "message",
    role: "assistant",
    model: toString(openaiResponse.model, "claude"),
    content,
    stop_reason: stopSequence !== null ? "stop_sequence" : stopReason,
    stop_sequence: stopSequence,
    stop_details: stopDetails,
    usage: claudeUsage,
  };

  return claudeResponse;
}

const OPENAI_TO_GEMINI_FINISH_REASON: Record<string, string> = {
  stop: "STOP",
  length: "MAX_TOKENS",
  tool_calls: "STOP",
  content_filter: "SAFETY",
};

/**
 * Parse an OpenAI tool-call `arguments` payload into a Gemini `functionCall.args`
 * object. Never throws: a provider emitting malformed/truncated JSON must not take
 * down the whole non-streaming response path, so an unparseable payload degrades to
 * `{}` (matching the streaming Gemini translator's behaviour).
 */
function parseFunctionCallArgs(args: unknown): Record<string, unknown> {
  if (typeof args !== "string") return toRecord(args);
  try {
    return toRecord(JSON.parse(args || "{}"));
  } catch {
    return {};
  }
}

/**
 * A Claude tool_use input: the parsed arguments, with the same repairs the streamed answer gets
 * (the tool's shim, and JSON-in-a-string values decoded where its schema says array or object).
 */
function parseToolUseInput(
  name: string,
  rawArguments: unknown,
  schema: JsonRecord | undefined
): Record<string, unknown> {
  const parsed = parseFunctionCallArgs(rawArguments);
  if (!hasToolCallShim(name, schema)) return parsed;
  // The raw text when there is one: a whole-arguments JSON string is unwrapped by the repair.
  const raw = typeof rawArguments === "string" ? rawArguments : JSON.stringify(parsed);
  try {
    return toRecord(JSON.parse(applyToolCallShimToBuffer(name, raw, schema)));
  } catch {
    return parsed;
  }
}

/**
 * Helper to convert an OpenAI chat.completion JSON object into the Gemini/Antigravity
 * `{ response: { candidates: [...] } }` envelope for non-streaming clients. Mirrors the
 * shape already produced for streaming by the registered
 * FORMATS.OPENAI -> FORMATS.ANTIGRAVITY translator
 * (translator/response/openai-to-antigravity.ts) so both paths agree.
 */
function convertOpenAINonStreamingToGeminiFamily(openaiResponse: JsonRecord): JsonRecord {
  const choices = openaiResponse.choices as unknown[] | undefined;
  const isChoicesArray = Array.isArray(choices);
  if (!isChoicesArray && openaiResponse.object !== "chat.completion") {
    return openaiResponse; // If it doesn't look like OpenAI, return as-is
  }

  const choice = isChoicesArray ? toRecord(choices[0]) : {};
  const messageObj = toRecord(choice.message);

  const parts: JsonRecord[] = [];
  const reasoningText = resolveReasoningText(messageObj);
  if (reasoningText) {
    parts.push({ text: reasoningText, thought: true });
  }
  if (typeof messageObj.content === "string" && messageObj.content.length > 0) {
    parts.push({ text: messageObj.content });
  }
  const toolCalls = Array.isArray(messageObj.tool_calls) ? messageObj.tool_calls : [];
  for (const toolCall of toolCalls) {
    const toolObj = toRecord(toolCall);
    const fn = toRecord(toolObj.function);
    parts.push({
      functionCall: {
        name: toString(fn.name),
        args: parseFunctionCallArgs(fn.arguments),
      },
    });
  }
  if (parts.length === 0) parts.push({ text: "" });

  const finishReason =
    OPENAI_TO_GEMINI_FINISH_REASON[toString(choice.finish_reason, "stop")] ?? "STOP";

  const usageSrc = toRecord(openaiResponse.usage);
  const promptTokens = toNumber(usageSrc.prompt_tokens, 0);
  const completionTokens = toNumber(usageSrc.completion_tokens, 0);

  const geminiResponse: JsonRecord = {
    response: {
      candidates: [
        {
          content: { role: "model", parts },
          finishReason,
          index: 0,
        },
      ],
      usageMetadata: {
        promptTokenCount: promptTokens,
        candidatesTokenCount: completionTokens,
        totalTokenCount: toNumber(usageSrc.total_tokens, promptTokens + completionTokens),
      },
      modelVersion: toString(openaiResponse.model, "unknown"),
      responseId: toString(openaiResponse.id, newResponseId()),
    },
  };

  return geminiResponse;
}
