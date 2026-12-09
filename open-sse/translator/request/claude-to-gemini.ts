import { register } from "../registry.ts";
import { FORMATS } from "../formats.ts";
import { DEFAULT_SAFETY_SETTINGS, tryParseJSON } from "../helpers/geminiHelper.ts";
import { DEFAULT_THINKING_GEMINI_SIGNATURE } from "../../config/defaultThinkingSignature.ts";
import { invalidRequestError } from "../helpers/claudeRequestParts.ts";
import { buildGeminiTools, sanitizeGeminiToolName } from "../helpers/geminiToolsSanitizer.ts";
import { capMaxOutputTokens, capThinkingBudget } from "../../../src/lib/modelCapabilities.ts";
import { getModelSpec } from "../../../src/shared/constants/modelSpecs.ts";
import { inferMediaMimeTypeFromUrl } from "../helpers/mediaMime.ts";
import { mergeConsecutiveSameRoleContents } from "./openai-to-gemini.ts";
import { claimToolCallSlot, type ToolCallSlot } from "../helpers/toolResultOrder.ts";
import { sanitizeFunctionResponseData } from "./openai-to-gemini/helpers.ts";

/** A tool_use block's name; one that is not text is refused in plain words. */
function toolUseName(block): string {
  if (typeof block.name !== "string") {
    throw invalidRequestError("Invalid request: the name of a tool_use block is not text.");
  }
  return block.name;
}

/**
 * A Claude image whose source is an HTTPS URL. Only HTTPS: Gemini fetches a `fileUri` itself,
 * and an `http:`, `data:` or `file:` value would only come back as a 400.
 */
function isUrlImageBlock(block): boolean {
  return (
    block?.type === "image" &&
    block.source?.type === "url" &&
    typeof block.source.url === "string" &&
    /^https:\/\//i.test(block.source.url)
  );
}

/**
 * Gemini's inlineData takes base64 only; a remote image goes as `fileData`. A Claude URL source
 * has no media type and Gemini refuses the `image/*` wildcard, so the type comes from the path.
 */
function urlImagePart(url: string) {
  return { fileData: { fileUri: url, mimeType: inferMediaMimeTypeFromUrl(url) } };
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
 * A tool_use id is unique only within one assistant turn; long agent sessions reuse an id for
 * another tool later. A conversation-wide id -> name map (last one wins) then names an earlier
 * functionResponse after the later tool, and Gemini refuses every following turn with 400
 * INVALID_ARGUMENT. So each tool_use is kept under its id with the message it is in, and each
 * tool_result takes the latest unanswered call before it (its own turn, even when an earlier
 * turn's result was compacted away), else the oldest unanswered one (see claimToolCallSlot).
 */
function createToolUseQueue() {
  const slotsById = new Map<unknown, ToolCallSlot<string>[]>();
  return {
    push(id: unknown, name: string, position: number) {
      const slot = { owner: name, position, answered: false };
      const slots = slotsById.get(id);
      if (slots) slots.push(slot);
      else slotsById.set(id, [slot]);
    },
    take(id: unknown, position: number): string | undefined {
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
  const result: {
    model: string;
    contents: Array<Record<string, unknown>>;
    generationConfig: Record<string, unknown>;
    safetySettings: unknown;
    systemInstruction?: { role: string; parts: Array<{ text: string }> };
    tools?: Array<{
      functionDeclarations?: Array<Record<string, unknown>>;
      googleSearch?: Record<string, unknown>;
      googleSearchRetrieval?: Record<string, unknown>;
    }>;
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

  // ── Build tool_use name lookup (for tool_result matching) ──────
  const toolUseNames = {};
  if (body.messages && Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (msg.role === "assistant" && Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === "tool_use" && block.id && block.name) {
            toolUseNames[block.id] = sanitizeToolName(toolUseName(block));
          }
        }
      }
    }
  }

  // ── Convert messages ───────────────────────────────────────────
  if (body.messages && Array.isArray(body.messages)) {
    const toolUseQueue = createToolUseQueue();
    for (const [position, msg] of body.messages.entries()) {
      const parts = [];
      // Images a tool returned inside a tool_result. They go in front of the turn's first
      // functionResponse: Gemini 4 refuses a tool-answer turn whose last part is not a
      // functionResponse, and the Claude -> OpenAI -> Gemini route gives the same order.
      const toolResultMedia = [];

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
              if (block.id) toolUseQueue.push(block.id, name, position);
              parts.push({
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
                // An image the tool returned (Read on a PNG, an MCP screenshot) becomes its
                // own part; as JSON text Gemini would read the base64 as words.
                const textParts = [];
                let hasImage = false;
                for (const c of content) {
                  const media =
                    base64ImagePart(c) ?? (isUrlImageBlock(c) ? urlImagePart(c.source.url) : null);
                  if (media) {
                    toolResultMedia.push(media);
                    hasImage = true;
                  } else {
                    textParts.push(c.type === "text" ? c.text : JSON.stringify(c));
                  }
                }
                content =
                  textParts.join("\n") ||
                  (hasImage ? "[tool returned an image; see attached]" : "");
              }
              let parsedContent = tryParseJSON(content);
              if (parsedContent === null) {
                parsedContent = { result: content };
              } else if (typeof parsedContent !== "object") {
                parsedContent = { result: parsedContent };
              }
              parts.push({
                functionResponse: {
                  ...(stripFunctionCallId ? {} : { id: block.tool_use_id }),
                  name:
                    toolUseQueue.take(block.tool_use_id, position) ??
                    (toolUseNames[block.tool_use_id] || "unknown"),
                  response: { result: sanitizeFunctionResponseData(parsedContent) },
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
          }
        }
      } else if (typeof msg.content === "string" && msg.content) {
        parts.push({ text: msg.content });
      }
      if (toolResultMedia.length > 0) {
        const firstResponse = parts.findIndex((part) => part.functionResponse);
        parts.splice(firstResponse === -1 ? parts.length : firstResponse, 0, ...toolResultMedia);
      }

      if (parts.length > 0) {
        // Map Claude roles to Gemini roles
        const geminiRole = msg.role === "assistant" ? "model" : "user";

        // Gemini 3+ expects the signature on all functionCall parts in a tool-call
        // batch. If there is no real signature, we don't inject a fake one because
        // Gemini API strictly validates it and returns 400.
        if (geminiRole === "model") {
          // No operation needed since we no longer inject fake signatures.
        }

        result.contents.push({ role: geminiRole, parts });
      }
    }
    // Two Claude turns of one role in a row (allowed by the Messages API, or left after an
    // empty turn was dropped) would be two Gemini contents of one role: Gemini refuses that
    // with a 400, so they become one content, as on the OpenAI -> Gemini path.
    result.contents = mergeConsecutiveSameRoleContents(
      result.contents as Parameters<typeof mergeConsecutiveSameRoleContents>[0]
    ) as typeof result.contents;
  }

  // ── Convert tools ──────────────────────────────────────────────
  const geminiTools = buildGeminiTools(body.tools, {
    toolNameMap,
  });
  if (geminiTools) {
    result.tools = geminiTools;
  }

  // ── Thinking config ────────────────────────────────────────────
  // Priority: thinking.budget_tokens (Claude native) > output_config.effort (Claude Code).
  if (model.startsWith("gemma-4")) {
    // gemma-4 models returns - 400: Thinking budget is not supported for this model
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
      result.generationConfig.thinkingConfig = {
        thinkingBudget: cappedBudget,
        // `budget_tokens: 0` on this explicit path is the client's dynamic-thinking
        // sentinel, not an off-switch — includeThoughts stays true regardless of the
        // (possibly cap-clamped) budget value. Only the reasoning_effort/output_config.effort
        // paths below treat a resulting budget of 0 as "thinking disabled".
        includeThoughts: true,
      };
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
        result.generationConfig.thinkingConfig = {
          thinkingBudget: budget,
          includeThoughts: true,
        };
      }
    }
  }

  const changedToolNameMap = new Map(
    [...toolNameMap.entries()].filter(
      ([sanitizedName, originalName]) => sanitizedName !== originalName
    )
  );
  if (changedToolNameMap.size > 0) {
    result._toolNameMap = changedToolNameMap;
  }

  return result;
}

// Register direct path only for plain Gemini API.
// Antigravity requires Cloud Code envelope wrapping,
// so they must use the existing hub path (Claude -> OpenAI -> target).
register(FORMATS.CLAUDE, FORMATS.GEMINI, claudeToGeminiRequest, null);
