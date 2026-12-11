import { register } from "../registry.ts";
import { FORMATS } from "../formats.ts";
import {
  DEFAULT_SAFETY_SETTINGS,
  buildGeminiThinkingConfig,
  cleanJSONSchemaForAntigravity,
  geminiModelRejectsThinkingConfig,
} from "../helpers/geminiHelper.ts";
import { buildGeminiTools, sanitizeGeminiToolName } from "../helpers/geminiToolsSanitizer.ts";
import { inferMediaMimeTypeFromUrl } from "../helpers/mediaMime.ts";
import { invalidRequestError } from "../helpers/claudeRequestParts.ts";
import { claimToolCallSlot, type ToolCallSlot } from "../helpers/toolResultOrder.ts";
import {
  isGeminiTrailingModelTurnRejectingModel,
  stripTrailingGeminiModelTurns,
} from "../helpers/geminiTrailingModelTurn.ts";
import {
  isClaudeServerWebSearchTool,
  isSoleClaudeServerWebSearchTool,
} from "../helpers/claudeServerWebSearch.ts";
import { readClaudeOutputSchema } from "../helpers/claudeOutputFormat.ts";
import { createSchemaBudget } from "../helpers/schemaBudget.ts";
import {
  buildGeminiThoughtSignatureKey,
  resolveGeminiThoughtSignature,
} from "../../services/geminiThoughtSignatureStore.ts";
import { capMaxOutputTokens, capThinkingBudget } from "../../../src/lib/modelCapabilities.ts";
import { getModelSpec } from "../../../src/shared/constants/modelSpecs.ts";
import {
  gemini38ThinkingConfig,
  isGeminiThinkingLevelModel,
  resolveClaudeNativeGeminiThinking,
} from "../../services/thinkingBudget.ts";

import {
  buildChangedToolNameMap,
  buildHistoricalToolResultContext,
  mergeConsecutiveSameRoleContents,
  ensureHistoryDoesNotOpenWithFunctionCall,
  sanitizeFunctionResponseData,
  type GeminiContent,
} from "./openai-to-gemini/helpers.ts";

/** A tool_use block's name; one that is not text is refused in plain words. */
function toolUseName(block): string {
  if (typeof block.name !== "string") {
    throw invalidRequestError("Invalid request: the name of a tool_use block is not text.");
  }
  return block.name;
}

/** A base64 Claude image as a Gemini inlineData part, or null when the source is not usable. */
function base64ImagePart(block) {
  const source = block?.source;
  if (block?.type !== "image" || source?.type !== "base64") return null;
  if (typeof source.data !== "string" || !source.data) return null;
  return { inlineData: { mimeType: source.media_type, data: source.data } };
}

/** The stop strings of a Claude request (`stop_sequences`, or `stop` as some clients send). */
function claudeStopSequences(body): string[] {
  const raw = body.stop_sequences ?? body.stop;
  const list = Array.isArray(raw) ? raw : [raw];
  return list.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
}

/**
 * A Claude `image` block whose source is an HTTPS URL (`{ type: "url", url }`), the shape
 * Claude accepts next to base64. HTTPS only, as `shared/validation/schemas/apiV1.ts` already
 * requires of every media URL ("media URLs must use HTTPS") and as Gemini documents for an
 * external fileUri. Anything else — an empty url, `http:`, a `data:` or `file:` URI — keeps
 * falling through and being dropped, rather than reaching Gemini as a fileUri it will reject.
 */
function isUrlImageBlock(block) {
  return (
    block?.type === "image" &&
    block.source?.type === "url" &&
    typeof block.source.url === "string" &&
    /^https:\/\//i.test(block.source.url)
  );
}

/**
 * Gemini cannot take a remote image as inlineData, which is base64-only, but its Part schema
 * accepts `fileData: { fileUri }` and fetches the asset itself — the same mapping
 * `helpers/geminiHelper.ts` uses for an OpenAI `image_url` that is a URL. A Claude URL
 * source carries no media type, and Gemini rejects the `image/*` wildcard with
 * `400 Unsupported mime type`, so the concrete type is inferred from the URL path.
 */
function urlImagePart(url) {
  return { fileData: { fileUri: url, mimeType: inferMediaMimeTypeFromUrl(url) } };
}

/**
 * A Claude `document` block (PDF etc.) maps to Gemini the same way the Claude ->
 * OpenAI -> Gemini route maps it: base64 -> inlineData, an HTTPS URL -> fileData
 * (HTTPS only, same rule as isUrlImageBlock), a text source -> plain text.
 * Without this case the block was dropped in user turns, so an attached PDF never
 * reached the model.
 */
function documentPart(block): { inlineData?: unknown; fileData?: unknown; text?: string } | null {
  const source = block?.source;
  if (source?.type === "base64") return base64DocumentPart(source);
  if (source?.type === "url") return urlDocumentPart(source);
  if (source?.type === "text" && typeof source.data === "string" && source.data) {
    return { text: source.data };
  }
  return null;
}

function base64DocumentPart(source) {
  if (typeof source.data !== "string" || !source.data) return null;
  return {
    inlineData: { mimeType: source.media_type || "application/pdf", data: source.data },
  };
}

function urlDocumentPart(source) {
  if (typeof source.url !== "string" || !/^https:\/\//i.test(source.url)) return null;
  return {
    fileData: { fileUri: source.url, mimeType: source.media_type || "application/pdf" },
  };
}

function isPlainTextPart(part: { text?: unknown }): boolean {
  return Object.keys(part).length === 1 && typeof part.text === "string";
}

function appendTextToFunctionResponse(
  part: { functionResponse?: { response?: Record<string, unknown> } },
  textParts: string[]
): boolean {
  const response = part.functionResponse?.response;
  // A failed tool_result carries its text in `error`, a successful one in `result`.
  const key = typeof response?.result === "string" ? "result" : "error";
  const current = response?.[key];
  if (!response || typeof current !== "string") return false;
  const combinedText = textParts.join("\n");
  if (!combinedText) return false;
  response[key] = current ? `${current}\n${combinedText}` : combinedText;
  return true;
}

function mergeTrailingTextIntoFunctionResponses(contents: GeminiContent[]) {
  for (const content of contents) {
    if (content.role !== "user") continue;

    const responseIndexes: number[] = [];
    for (let index = 0; index < content.parts.length; index++) {
      if (content.parts[index].functionResponse) responseIndexes.push(index);
    }

    for (let responseNumber = responseIndexes.length - 1; responseNumber >= 0; responseNumber--) {
      const responseIndex = responseIndexes[responseNumber];
      const nextResponseIndex = responseIndexes[responseNumber + 1] ?? content.parts.length;
      const textIndexes: number[] = [];
      const textParts: string[] = [];
      for (let index = responseIndex + 1; index < nextResponseIndex; index++) {
        const part = content.parts[index];
        if (isPlainTextPart(part)) {
          textIndexes.push(index);
          textParts.push(part.text as string);
        }
      }
      if (textParts.length === 0) continue;
      if (!appendTextToFunctionResponse(content.parts[responseIndex], textParts)) continue;
      for (const index of textIndexes.reverse()) content.parts.splice(index, 1);
    }

    // Origin now lifts a following system turn into leading text on the same
    // user tool-result content. Fold that text into the first functionResponse
    // so Vertex still sees a single functionResponse part.
    const firstResponseIndex = content.parts.findIndex((part) => part.functionResponse);
    if (firstResponseIndex <= 0) continue;
    const leadingIndexes: number[] = [];
    const leadingTexts: string[] = [];
    let leadingOnlyText = true;
    for (let index = 0; index < firstResponseIndex; index++) {
      const part = content.parts[index];
      if (isPlainTextPart(part)) {
        leadingIndexes.push(index);
        leadingTexts.push(part.text as string);
      } else {
        leadingOnlyText = false;
        break;
      }
    }
    if (!leadingOnlyText || leadingTexts.length === 0) continue;
    if (!appendTextToFunctionResponse(content.parts[firstResponseIndex], leadingTexts)) continue;
    for (const index of leadingIndexes.reverse()) content.parts.splice(index, 1);
  }
}

// Every turn re-sends all earlier tool_result images; keep only the newest few.
const MAX_TOOL_RESULT_IMAGES = 5;
const TOOL_RESULT_IMAGE_PLACEHOLDER = "[Earlier tool result image omitted to bound request size]";

type ToolUseOccurrence = { name: string; signature: string | null };

/**
 * A `tool_use.id` is only unique within one assistant turn: long agent sessions can reuse
 * one id for different tools across turns. A conversation-wide `id → name` map (last wins)
 * then names an earlier turn's functionResponse after a later tool, and Gemini rejects the
 * whole request with 400 INVALID_ARGUMENT on every following turn. So each tool_use is kept
 * under its id with the message it is in, and each tool_result takes the latest unanswered
 * call before it (its own turn, even when an earlier turn's result was compacted away), else
 * the oldest unanswered one (see claimToolCallSlot).
 */
function createToolUseOccurrenceQueue() {
  const slotsById = new Map<unknown, ToolCallSlot<ToolUseOccurrence>[]>();
  return {
    push(id: unknown, occurrence: ToolUseOccurrence, position: number) {
      const slot = { owner: occurrence, position, answered: false };
      const slots = slotsById.get(id);
      if (slots) slots.push(slot);
      else slotsById.set(id, [slot]);
    },
    consume(id: unknown, position: number): ToolUseOccurrence | undefined {
      return claimToolCallSlot(slotsById.get(id), position)?.owner;
    },
  };
}

/**
 * Direct Claude → Gemini request translator.
 * Converts Claude Messages API body directly to Gemini format,
 * skipping the OpenAI hub intermediate step.
 */
export function claudeToGeminiRequest(model, body, stream, credentials = null) {
  const toolNameMap = new Map<string, string>();
  const sanitizeToolName = (name: string) =>
    sanitizeGeminiToolName(name, {
      toolNameMap,
    });
  // Vertex AI rejects the `id` field inside function_call / function_response parts.
  // The public Gemini API keeps it for Gemini 3+ signature matching, so this
  // is scoped to the routed vertex provider only (threaded via credentials._provider).
  const provider = credentials && typeof credentials === "object" ? credentials._provider : null;
  const stripFunctionCallId = provider === "vertex" || provider === "vertex-partner";
  // Thread the signature namespace so a thinking model's thoughtSignature (cached on the
  // Gemini→Claude response turn under `<connectionId>:<toolUseId>`) is found and
  // re-attached on the follow-up Claude→Gemini request. Without this, Claude Desktop
  // combo turns hit HTTP 400 "missing thought_signature" (parity).
  const signatureNamespace =
    credentials &&
    typeof credentials === "object" &&
    typeof credentials._signatureNamespace === "string"
      ? credentials._signatureNamespace
      : null;
  const result: {
    model: string;
    contents: GeminiContent[];
    generationConfig: Record<string, unknown>;
    safetySettings: unknown;
    systemInstruction?: { role: string; parts: Array<{ text: string }> };
    tools?: Array<{
      functionDeclarations?: Array<Record<string, unknown>>;
      googleSearch?: Record<string, unknown>;
      googleSearchRetrieval?: Record<string, unknown>;
    }>;
    toolConfig?: { functionCallingConfig: Record<string, unknown> };
    _toolNameMap?: Map<string, string>;
  } = {
    model: model,
    contents: [],
    generationConfig: {},
    // Honor an explicit caller-supplied safetySettings (including one that itself
    // requests HARM_CATEGORY_CIVIC_INTEGRITY — the caller's explicit choice), matching
    // the openai-to-gemini.ts standard-path behavior. See DEFAULT_SAFETY_SETTINGS.
    safetySettings: body.safetySettings || DEFAULT_SAFETY_SETTINGS,
  };

  // ── Generation config ──────────────────────────────────────────
  if (body.temperature !== undefined) {
    result.generationConfig.temperature = body.temperature;
  }
  if (body.top_p !== undefined) {
    result.generationConfig.topP = body.top_p;
  }
  if (body.top_k !== undefined) {
    result.generationConfig.topK = body.top_k;
  }
  if (body.max_tokens !== undefined) {
    const maxOutputTokens = capMaxOutputTokens(model, body.max_tokens);
    if (maxOutputTokens !== null) {
      result.generationConfig.maxOutputTokens = maxOutputTokens;
    }
  }
  const stopSequences = claudeStopSequences(body);
  if (stopSequences.length > 0) {
    result.generationConfig.stopSequences = stopSequences;
  }

  // ── System instruction ─────────────────────────────────────────
  if (body.system) {
    let systemText;
    if (Array.isArray(body.system)) {
      if (body.system.some((s) => s == null)) {
        throw invalidRequestError("Invalid request: system holds a null entry.");
      }
      systemText = body.system.map((s) => s.text || "").join("\n");
    } else {
      systemText = String(body.system);
    }
    if (systemText) {
      result.systemInstruction = {
        role: "system",
        parts: [{ text: systemText }],
      };
    }
  }

  // ── Build tool_use name lookup + resolve thought signatures ────
  // Standard Gemini rejects signature-less native functionCall parts with
  // HTTP 400. Match the OPENAI→GEMINI "context" policy: only
  // emit native functionCall/functionResponse when a real signature is
  // available; otherwise represent history as context text.
  const toolUseNames: Record<string, string> = {};
  const resolvedSignatures = new Map<string, string>();
  // Same signatures keyed by the tool_use block itself, so a reused id keeps each
  // occurrence's own signature (the id-keyed map above is only a fallback).
  const toolUseSignatures = new Map<object, string>();
  if (body.messages && Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (msg.role === "assistant" && Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === "tool_use" && block.id && block.name) {
            toolUseNames[block.id] = sanitizeToolName(toolUseName(block));
            const clientSignature =
              (typeof block.thoughtSignature === "string" && block.thoughtSignature) ||
              (typeof block.thought_signature === "string" && block.thought_signature) ||
              null;
            const resolved = resolveGeminiThoughtSignature(
              buildGeminiThoughtSignatureKey(signatureNamespace, block.id),
              clientSignature
            );
            if (typeof resolved === "string" && resolved.length > 0) {
              resolvedSignatures.set(block.id, resolved);
              toolUseSignatures.set(block, resolved);
            }
          }
        }
      }
    }
  }

  // ── Convert messages ───────────────────────────────────────────
  if (body.messages && Array.isArray(body.messages)) {
    // Tool-ids whose functionCall was omitted (no stored thought_signature) so the
    // matching tool_result becomes text instead of a Gemini-400'd functionResponse.
    const omittedToolCallIds = new Set<string>();
    const toolUseOccurrences = createToolUseOccurrenceQueue();
    // Base64 tool_result image parts in request order, for the cap after the loop.
    const toolResultInlineImages: Array<Record<string, unknown>> = [];
    for (const [position, msg] of body.messages.entries()) {
      const parts = [];
      // Images and documents a tool returned inside a tool_result. They go in front of the
      // turn's first functionResponse: Gemini 4 refuses a tool-answer turn whose last part is
      // not a functionResponse, and the Claude -> OpenAI -> Gemini route gives the same order.
      const toolResultImageParts = [];

      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block == null) {
            throw invalidRequestError("Invalid request: a message's content holds a null entry.");
          }
          switch (block.type) {
            case "text":
              if (block.text) parts.push({ text: block.text });
              break;

            case "thinking":
              // Preserve thinking blocks as thought parts
              if (block.thinking) {
                parts.push({ thought: true, text: block.thinking });
              }
              break;

            case "tool_use": {
              const name = sanitizeToolName(toolUseName(block));
              const signatureForToolCall = toolUseSignatures.get(block);
              if (block.id) {
                toolUseOccurrences.push(
                  block.id,
                  { name, signature: signatureForToolCall ?? null },
                  position
                );
              }
              // Signature-less historical tool_use → omit native functionCall
              // (context mode). Matching tool_result becomes context text below.
              if (!signatureForToolCall) {
                break;
              }

              // each functionCall part carries its OWN resolved
              // thoughtSignature — a parallel (multi tool_use) turn can have a
              // real, individually-valid signature per tool call, and Gemini
              // 3.x rejects the request if any functionCall in the turn is
              // missing one. Previously only the first functionCall of the
              // message kept its signature; this dropped valid signatures for
              // every subsequent parallel tool call in the same turn.
              parts.push({
                ...(signatureForToolCall ? { thoughtSignature: signatureForToolCall } : {}),
                functionCall: {
                  ...(stripFunctionCallId ? {} : { id: block.id }),
                  name,
                  args: block.input || {},
                },
              });
              break;
            }

            case "tool_result": {
              let content = block.content;
              if (Array.isArray(content)) {
                if (content.some((c) => c == null)) {
                  throw invalidRequestError(
                    "Invalid request: the content of a tool_result holds a null entry."
                  );
                }
                // A base64 image (the Read tool on a PNG, an MCP screenshot) becomes an
                // inlineData part, as claude-to-openai.ts lifts it into an image turn
                // JSON.stringify would hand Gemini the base64 as text.
                // Documents follow the same rule — a PDF inside a tool result is
                // attached as a part, never serialized into the text.
                const textParts = [];
                let hasImage = false;
                let hasDocument = false;
                for (const c of content) {
                  const imagePart = base64ImagePart(c);
                  if (imagePart) {
                    toolResultImageParts.push(imagePart);
                    toolResultInlineImages.push(imagePart);
                    hasImage = true;
                  } else if (isUrlImageBlock(c)) {
                    toolResultImageParts.push(urlImagePart(c.source.url));
                    hasImage = true;
                  } else if (c.type === "document") {
                    const document = documentPart(c);
                    if (document && (document.inlineData || document.fileData)) {
                      toolResultImageParts.push(document);
                      hasDocument = true;
                    } else if (document?.text !== undefined) {
                      textParts.push(document.text);
                    } else {
                      textParts.push(JSON.stringify(c));
                    }
                  } else {
                    textParts.push(c.type === "text" ? c.text : JSON.stringify(c));
                  }
                }
                content =
                  textParts.join("\n") ||
                  (hasImage
                    ? "[tool returned an image; see attached]"
                    : hasDocument
                      ? "[tool returned a document; see attached]"
                      : "");
              }
              const toolUseId = block.tool_use_id;
              // Pair with this id's tool_use (see createToolUseOccurrenceQueue); the id-keyed
              // maps are only a fallback when no tool_use with this id was sent.
              const pairedToolUse = toolUseOccurrences.consume(toolUseId, position);
              const name = pairedToolUse
                ? pairedToolUse.name
                : toolUseNames[toolUseId] || "unknown";
              const hasSignedToolUse = pairedToolUse
                ? pairedToolUse.signature !== null
                : resolvedSignatures.has(toolUseId);

              // Signature-less history: represent as context text so Gemini 3+
              // does not reject a native functionResponse without a matching
              // signed functionCall.
              if (!hasSignedToolUse) {
                parts.push({
                  text: buildHistoricalToolResultContext(
                    name,
                    content ?? "",
                    block.is_error === true
                  ),
                });
                break;
              }

              parts.push({
                functionResponse: {
                  ...(stripFunctionCallId ? {} : { id: toolUseId }),
                  name,
                  response: {
                    [block.is_error === true ? "error" : "result"]:
                      sanitizeFunctionResponseData(content ?? ""),
                  },
                },
              });
              break;
            }

            case "image":
              // Base64 image → Gemini inlineData
              if (block.source?.type === "base64") {
                parts.push({
                  inlineData: {
                    mimeType: block.source.media_type,
                    data: block.source.data,
                  },
                });
              } else if (isUrlImageBlock(block)) {
                parts.push(urlImagePart(block.source.url));
              }
              break;

            case "document": {
              const document = documentPart(block);
              if (document) parts.push(document);
              break;
            }
          }
        }
      } else if (typeof msg.content === "string" && msg.content) {
        parts.push({ text: msg.content });
      }
      if (toolResultImageParts.length > 0) {
        const firstResponse = parts.findIndex((part) => part.functionResponse);
        parts.splice(firstResponse === -1 ? parts.length : firstResponse, 0, ...toolResultImageParts);
      }

      if (parts.length > 0) {
        // Map Claude roles to Gemini roles
        const geminiRole = msg.role === "assistant" ? "model" : "user";
        result.contents.push({ role: geminiRole, parts });
      }
    }
    // Turn the oldest images into text in place, so part order stays valid.
    const droppedImages = toolResultInlineImages.slice(0, -MAX_TOOL_RESULT_IMAGES);
    for (const part of droppedImages) {
      delete part.inlineData;
      part.text = TOOL_RESULT_IMAGE_PLACEHOLDER;
    }
    if (droppedImages.length > 0) {
      console.warn(
        `TOOL_RESULT_IMAGE_CAP kept=${MAX_TOOL_RESULT_IMAGES} dropped=${droppedImages.length}`
      );
    }
  }

  // ── Convert tools ──────────────────────────────────────────────
  // Claude Code's WebSearch sends Anthropic's dated web-search *server* tool as the
  // request's sole tool. `buildGeminiTools` only recognizes the non-versioned
  // `web_search` type, so normalize the dated form to the marker it maps to
  // `{ googleSearch: {} }`. A mixed request (server tool next to custom tools) must
  // NOT enable grounding — Antigravity 400s on a built-in tool mixed with
  // functionDeclarations, and the custom tools have to survive — so there the server
  // tool is dropped, matching the hub lane (claude-to-openai.ts).
  const geminiToolsInput = Array.isArray(body.tools)
    ? isSoleClaudeServerWebSearchTool(body.tools)
      ? [{ type: "web_search" }]
      : body.tools.filter((tool) => !isClaudeServerWebSearchTool(tool))
    : body.tools;
  const schemaBudget = createSchemaBudget();
  const geminiTools = buildGeminiTools(geminiToolsInput, {
    toolNameMap,
    schemaBudget,
  });
  if (geminiTools) {
    result.tools = geminiTools;
  }

  const outputSchema = readClaudeOutputSchema(body);
  if (outputSchema) {
    result.generationConfig.responseMimeType = "application/json";
    result.generationConfig.responseSchema = cleanJSONSchemaForAntigravity(outputSchema, {
      preserveNullable: true,
      budget: schemaBudget,
      location: "output_config.format",
    });
  }

  // ── Tool choice ────────────────────────────────────────────────
  // Claude tool_choice -> Gemini toolConfig. "auto" is Gemini's default, so it sets nothing.
  const declaredNames = (geminiTools ?? []).flatMap((tool) =>
    (tool.functionDeclarations ?? []).map((declaration) => declaration.name as string)
  );
  const choice = body.tool_choice;
  const choiceType = typeof choice === "string" ? choice : choice?.type;
  // A forced Claude server web search tool was dropped above (or became googleSearch).
  const forcesServerTool =
    choiceType === "tool" &&
    Array.isArray(body.tools) &&
    body.tools.some((tool) => isClaudeServerWebSearchTool(tool) && tool.name === choice.name);
  if (choiceType === "none") {
    // No tool call is wanted, so a native search tool (googleSearch) goes too.
    if (declaredNames.length > 0) {
      result.toolConfig = { functionCallingConfig: { mode: "NONE" } };
    } else {
      delete result.tools;
    }
  } else if (
    declaredNames.length > 0 &&
    (choiceType === "any" || (choiceType === "tool" && !forcesServerTool))
  ) {
    const functionCallingConfig: Record<string, unknown> = { mode: "ANY" };
    if (choiceType === "tool") {
      const forcedName = typeof choice.name === "string" ? sanitizeToolName(choice.name) : "";
      if (!declaredNames.includes(forcedName)) {
        throw Object.assign(
          new Error(`tool_choice names "${choice.name}", which is not in the tools list.`),
          { statusCode: 400, errorType: "invalid_request_error" }
        );
      }
      functionCallingConfig.allowedFunctionNames = [forcedName];
    }
    result.toolConfig = { functionCallingConfig };
  }

  // ── Thinking config ────────────────────────────────────────────
  // Priority: thinking.budget_tokens (Claude native) > output_config.effort (Claude Code).
  // Models without thinking support (TTS, transcription, gemini-2.5-flash-image)
  // 400 on ANY thinkingConfig, so they skip both paths below.
  const rejectsThinkingConfig = geminiModelRejectsThinkingConfig(model);
  const nativeThinking = rejectsThinkingConfig
    ? null
    : resolveClaudeNativeGeminiThinking(model, body);
  if (nativeThinking !== null) {
    result.generationConfig.thinkingConfig = nativeThinking;
  } else if (model.startsWith("gemma-4") || rejectsThinkingConfig) {
    // gemma-4 models returns - 400: Thinking budget is not supported for this model
  } else if (
    body.thinking?.type === "disabled" ||
    // An enabled numeric budget keeps its priority over effort (see the priority note above).
    (!(body.thinking?.type === "enabled" && typeof body.thinking.budget_tokens === "number") &&
      typeof body.output_config?.effort === "string" &&
      body.output_config.effort.toLowerCase() === "none")
  ) {
    // The client asked for no thinking. Gemini 2.5 thinks dynamically when no thinkingConfig is
    // sent, so switch it off explicitly, as the OpenAI path does for reasoning_effort "none".
    // Models with a thinking-level knob or a zero budget cap (gemini-3 style) have no numeric
    // off switch and reject a zero budget: leave them on the upstream default. Gemini 2.5 Pro
    // cannot switch thinking off either (budget 128..32768, a zero budget answers 400).
    const spec = getModelSpec(model);
    if (
      !isGeminiThinkingLevelModel(model) &&
      !spec?.geminiThinkingLevels?.length &&
      spec?.thinkingBudgetCap !== 0 &&
      !/gemini-2\.5-pro/i.test(model)
    ) {
      result.generationConfig.thinkingConfig = buildGeminiThinkingConfig(model, 0, false);
    }
  } else if (body.thinking?.type === "enabled" && typeof body.thinking.budget_tokens === "number") {
    // typeof check ensures only numeric budget_tokens triggers the thinking path;
    // non-numeric values (e.g. string "auto") fall through to the effort-based path.
    // A truthy check here dropped `budget_tokens: 0` (dynamic thinking).
    // `undefined` (no budget specified) still falls through to the effort branch.
    // Cap to the model's real thinking-budget limit.
    const cappedBudget = capThinkingBudget(model, body.thinking.budget_tokens);
    // Only send thinkingConfig if the model supports thinking via budget.
    // Models with thinkingBudgetCap:0 (e.g. gemini-3-flash) reject
    // thinkingConfig even when capped to 0. The supportsThinking flag
    // tracks thinkingLevel support, not thinkingBudget; use thinkingBudgetCap
    // as the reliable indicator (gemini-2.5-flash has supportsThinking:false
    // but thinkingBudgetCap:24576, meaning it supports thinking via budget).
    // Models not in MODEL_SPECS (thinkingBudgetCap=undefined) default to allowed.
    if (cappedBudget > 0 || getModelSpec(model)?.thinkingBudgetCap !== 0) {
      // `budget_tokens: 0` on this explicit path is the client's dynamic-thinking
      // sentinel, not an off-switch — includeThoughts stays true regardless of the
      // (possibly cap-clamped) budget value. Only the reasoning_effort/output_config.effort
      // paths below treat a resulting budget of 0 as "thinking disabled".
      // Flash-Lite models 400 on thinkingBudget 0, so it is omitted for them.
      result.generationConfig.thinkingConfig = isGeminiThinkingLevelModel(model)
        ? gemini38ThinkingConfig(model, cappedBudget, body)
        : buildGeminiThinkingConfig(model, cappedBudget, true);
    }
  } else if (typeof body.output_config?.effort === "string") {
    const effort = body.output_config.effort.toLowerCase();
    const effortBudgetMap: Record<string, number> = {
      none: 0,
      low: 1024,
      medium: 10240,
      high: 32768,
      max: 131072,
      xhigh: 131072,
    };
    const rawBudget = effortBudgetMap[effort];
    // Clamp to the model's real thinking-budget cap. This path previously
    // sent the raw value with no cap, so a Claude-Code client hitting a Flash-tier
    // Gemini target via output_config.effort="high" sent 32768 (> 24576) → 400.
    // capThinkingBudget narrows 32768 to e.g. gemini-2.5-flash's 24576 while leaving
    // pro-tier (real cap 32768) untouched.
    const budget = rawBudget !== undefined ? capThinkingBudget(model, rawBudget) : undefined;
    if (budget !== undefined && budget > 0) {
      // Only send thinkingConfig if the model supports thinking via budget.
      // Models with thinkingBudgetCap:0 (e.g. gemini-3-flash) reject
      // thinkingConfig even for effort-based paths.
      if (getModelSpec(model)?.thinkingBudgetCap !== 0) {
        result.generationConfig.thinkingConfig = isGeminiThinkingLevelModel(model)
          ? gemini38ThinkingConfig(model, budget, body)
          : {
              thinkingBudget: budget,
              includeThoughts: true,
            };
      }
    }
  }

  // Gemini lowercases tool names in its functionCall responses, so identity
  // entries (Read → Read) still need a lowercase alias ("read" → "Read") for
  // gemini-to-claude to restore the casing Claude Code registered (parity
  // — that fix landed on the openai-to-gemini path only).
  const changedToolNameMap = buildChangedToolNameMap(toolNameMap);
  if (changedToolNameMap) {
    result._toolNameMap = changedToolNameMap;
  }

  // Gemini strictly rejects requests containing consecutive messages with the same role
  // (400 INVALID_ARGUMENT: "Request contains consecutive messages with the same role").
  // Normalize adjacent same-role messages by concatenating their parts.
  result.contents = mergeConsecutiveSameRoleContents(result.contents, model);
  mergeTrailingTextIntoFunctionResponses(result.contents);
  // Guard the one alternation violation the merge above cannot reach: history
  // that opens with a functionCall-bearing turn instead of a user turn.
  result.contents = ensureHistoryDoesNotOpenWithFunctionCall(result.contents);
  // Gemini 3.x rejects a request ending on a model turn (assistant prefill) —
  // Gated so models that accept prefill are untouched.
  if (isGeminiTrailingModelTurnRejectingModel(model)) {
    result.contents = stripTrailingGeminiModelTurns(result.contents);
  }

  return result;
}

// Register direct path only for plain Gemini API.
// Antigravity requires Cloud Code envelope wrapping,
// so they must use the existing hub path (Claude -> OpenAI -> target).
register(FORMATS.CLAUDE, FORMATS.GEMINI, claudeToGeminiRequest, null);
