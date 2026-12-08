/**
 * The Kiro request body (`conversationState`, `inferenceConfig`, `additionalModelRequestFields`,
 * `_clientLimits`) from what a client request asks for. Shared by the OpenAI translator
 * (openai-to-kiro.ts) and the Claude translator (claude-to-kiro.ts): each reads its own format
 * into a KiroRequest, and every Kiro rule below exists once.
 */
import { v4 as uuidv4, v5 as uuidv5 } from "uuid";
import { capMaxOutputTokens, capThinkingBudget } from "@/lib/modelCapabilities";
import { modelRefusesSamplingParams } from "../../../services/claudeCodeConstraints.ts";
import {
  KiroModelError,
  kiroEffortForModel,
  resolveKiroModelAlias,
  supportsKiroAdaptiveThinking,
} from "./adaptiveThinking.ts";
import { KiroTurnBuilder } from "./kiroTurns.ts";
import { kiroToolName } from "../../../utils/kiroSanitizer.ts";

/**
 * Anthropic's direct-provider `[1m]` context-1m beta suffix. Kiro is AWS
 * Bedrock-backed and does not honor it, so forwarding a `kr/*` model id that
 * carries `[1m]` produces a malformed upstream model id at Bedrock.
 */
export const KIRO_UNSUPPORTED_CONTEXT_1M_SUFFIX = "[1m]";
export const KIRO_UNSUPPORTED_CONTEXT_1M_MESSAGE =
  "[kr/*] '[1m]' suffix is not supported by Kiro upstream. Kiro is AWS " +
  "Bedrock-backed and does not honor Anthropic's context-1m beta. Use a " +
  "direct-Anthropic provider for 1M-context routing.";

/**
 * Kiro is AWS Bedrock-backed, so Anthropic's direct-provider `[1m]` context
 * beta cannot be forwarded as part of a `kr/*` model id.
 */
export function hasUnsupportedKiroContextSuffix(model: unknown): boolean {
  return (
    typeof model === "string" && model.toLowerCase().includes(KIRO_UNSUPPORTED_CONTEXT_1M_SUFFIX)
  );
}

/** What a client request asks of Kiro, read from the client's own format. */
export type KiroRequest = {
  /** Tool definitions (`{function: {name, description, parameters}}` or `{name, ...}`). */
  tools: unknown[];
  /**
   * Tool names used in the history, in order: the schema Kiro needs when no tools came. Read
   * after the model checks, so a bad model id is reported before a malformed history.
   */
  historyToolNames: () => string[];
  /** Feeds the client's messages to the builder; returns kiroSystemTurnSplit()'s value. */
  buildTurns: (builder: KiroTurnBuilder) => number;
  /** The request's max_tokens, or undefined (thinking is then bounded by the model's window). */
  maxTokens: number | undefined;
  temperature: unknown;
  topP: unknown;
  /** Words that stand in for a structured-output field (kiroJsonInstruction), or "". */
  jsonInstruction: string;
  /**
   * Which tool use the client asks for (Anthropic `tool_choice`, OpenAI `tool_choice`): "auto"
   * (the default), "any" (some tool), "none" (no tool) or "tool" with the tool's name.
   */
  toolChoice?: KiroToolChoice;
  /** At most one tool call in the answer (`disable_parallel_tool_use`, `parallel_tool_calls: false`). */
  oneToolCall?: boolean;
  /** The reasoning effort the request asks for (kiroEffortLevel), or "". */
  effort: string;
  /**
   * The client's own thinking budget (Anthropic `thinking.budget_tokens`) when no effort was
   * named: the thinking length asked instead of the effort's (a budget of 100000 is not 32000).
   */
  thinkingBudget?: number;
  /**
   * The effort when neither the request nor the model id names one (Anthropic's default for
   * adaptive thinking), or "". The model id's effort suffix comes first.
   */
  defaultEffort?: string;
  /** The client switched thinking off. */
  thinkingOff: boolean;
  /** The client's stop sequences and max_tokens, applied by the executor (`_clientLimits`). */
  clientStop: string[];
  clientMaxTokens: number;
  /** Set by the Claude translator: the executor answers in Anthropic events, not OpenAI chunks. */
  answerFormat?: string;
};

export type KiroToolChoice = { kind: "auto" | "any" | "none" } | { kind: "tool"; name: string };

/**
 * The instruction that stands in for a tool choice (Kiro has no such field), or "" for the
 * default (auto, any number of calls) and for a request without tools. The model sees a tool
 * by its Kiro name (kiroToolName), so a forced tool is named that way.
 */
export function kiroToolChoiceInstruction(
  choice: KiroToolChoice | undefined,
  oneToolCall: boolean,
  hasTools: boolean
): string {
  if (!hasTools) return "";
  const kind = choice?.kind || "auto";
  if (kind === "none") return "Do not call any tool in this reply; answer in text only.";
  if (choice?.kind === "tool") {
    const name = kiroToolName(choice.name);
    return oneToolCall
      ? `Reply with only one call to the tool ${name}, with no other tool call and no text before or after it.`
      : `Reply with only a call to the tool ${name}, with no text before or after it.`;
  }
  if (kind === "any") {
    return oneToolCall
      ? "Reply with only one call to one of the available tools, with no text before or after it."
      : "Reply with only a call to one or more of the available tools, with no text before or after it.";
  }
  return oneToolCall ? "Call at most one tool in this reply." : "";
}

/** Kiro's accepted reasoning-effort levels (`output_config.effort`). */
const KIRO_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];

/** A requested effort as Kiro's level: OpenAI's `minimal` is `low`; anything else unknown is "". */
export function kiroEffortLevel(effort: string): string {
  const level = effort === "minimal" ? "low" : effort;
  return KIRO_EFFORT_LEVELS.includes(level) ? level : "";
}

/**
 * The instruction that stands in for a structured-output request (Kiro has no format field):
 * one JSON value matching `schema`, or one JSON object.
 */
export function kiroJsonInstruction(kind: "json_schema" | "json_object", schema?: unknown): string {
  if (kind === "json_schema") {
    let text = "";
    try {
      text = JSON.stringify(schema);
    } catch {
      return "";
    }
    return (
      "Reply with exactly one JSON value that matches this JSON Schema, and nothing else: no code " +
      `fence, no text before or after it.\nSchema: ${text}`
    );
  }
  return "Reply with exactly one JSON object and nothing else: no code fence, no text before or after it.";
}

/**
 * Soft `<max_thinking_length>` budget for the Kiro prompt directive, per effort
 * level. Anthropic publishes no effort→token mapping (effort is "a behavioral
 * signal, not a strict token budget"), so this is a heuristic tuned against the
 * live CodeWhisperer stream, where a larger budget measurably deepens reasoning
 * up to the model cap. It is a hint the model may honor, not a hard cap (the hard
 * enable signal is `<thinking_mode>`); the caller clamps it to the model's cap.
 */
function thinkingLengthForEffort(effort: string): number {
  switch (effort) {
    case "max":
      return 120000;
    case "xhigh":
      return 64000;
    case "high":
      return 32000;
    case "medium":
      return 16000;
    default:
      return 8000; // low
  }
}

/** Room kept for the answer when thinking is bounded by max_tokens (Anthropic's 1024 floor). */
const KIRO_ANSWER_ROOM = 1024;

/**
 * The thinking length within the max_tokens Kiro is given: on Anthropic's own service thinking
 * counts toward max_tokens (budget_tokens must stay below it), so a length above what max_tokens
 * leaves after room for the answer asks for thinking the request has no room for. Never below
 * 1024; with no max_tokens the effort's length stands.
 */
function thinkingLengthWithin(length: number, maxTokens: number): number {
  if (!(maxTokens > 0)) return length;
  return Math.max(KIRO_ANSWER_ROOM, Math.min(length, maxTokens - KIRO_ANSWER_ROOM));
}

/**
 * The thinking length of a turn that carries only tool results: a step in the middle of an agent's
 * turn, after the long thought that followed the person's message. A quarter of the effort's
 * length, at least 4000 and at most 16000 (xhigh 64000 becomes 16000). On the real service one
 * conversation of about 190 000 tokens at xhigh thought 76 000 to 152 000 characters before each
 * of its six longest steps, each a single small command; with the full length every step took
 * eight to ten minutes. Measured on made-up agent turns, a step thought at most 1 600 characters
 * at any effort, well below 16000 tokens.
 */
function toolTurnThinkingLength(effortLength: number): number {
  return Math.min(effortLength, Math.max(4000, Math.min(16000, Math.floor(effortLength / 4))));
}

/**
 * The shorter thinking of a tool-result turn is an opt-in: `TROUTEAI_KIRO_SHORT_TOOL_TURN=1` (or
 * `true`, `on`, `yes`). By default every turn gets the full thinking length of its effort, so the
 * gateway never asks for less thinking than the client asked. Measured on tool turns with known
 * answers at xhigh, the cut was faster on heavy steps but got one answer wrong that the full
 * length got right. Read on every request.
 */
export function kiroShortToolTurnEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = String(env.TROUTEAI_KIRO_SHORT_TOOL_TURN ?? "")
    .trim()
    .toLowerCase();
  return ["1", "true", "on", "yes"].includes(value);
}

const NAMESPACE_KIRO = "34f7193f-561d-4050-bc84-9547d953d6bf";

/**
 * Build the Kiro payload for `model` from what the request asks (`request`). `credentials`
 * carries the account's profile and, from chatCore, `_preCompressionBody` (the client's body
 * before compression, whose first user message seeds the conversation id).
 */
export function assembleKiroPayload(model, request: KiroRequest, credentials) {
  // Reject the Anthropic-only `[1m]` context beta before it reaches Bedrock —
  // Kiro cannot honor it and a forwarded `kr/*[1m]` id is malformed upstream.
  if (hasUnsupportedKiroContextSuffix(model)) {
    throw new KiroModelError(String(model), KIRO_UNSUPPORTED_CONTEXT_1M_MESSAGE);
  }
  // Normalize model name: Claude Code sends dashes (claude-sonnet-4-6),
  // Kiro API expects dots (claude-sonnet-4.6). Convert trailing version segment.
  // The minor group is bounded to 1-2 digits so date-suffixed ids (e.g.
  // claude-opus-4-20250514) are never mistaken for a dash-separated minor
  // version and corrupted into claude-opus-4.20250514.
  // The supported `-thinking` selector is a local alias: strip it before the request leaves
  // TRouteAI so Kiro only receives a real upstream model ID. Non-functional agentic and
  // auto-kiro aliases are rejected above instead of silently degrading to another model.
  const {
    upstream: normalizedModel,
    thinking: modelRequestsThinking,
    effort: suffixEffort,
  } = resolveKiroModelAlias(model);
  let tools = request.tools;
  const maxTokens = request.maxTokens ?? 32000;
  const temperature = request.temperature;
  const topP = request.topP;

  // Kiro rejects history that references toolUses/toolResults without a tools
  // schema in userInputMessageContext. When callers omit the tools but the
  // message history still contains tool calls, synthesize a minimal tool schema
  // from the tool names present in history so Kiro accepts the request instead
  // of returning `Improperly formed request`. This preserves tool-call history
  // and is a no-op when tools were sent.
  if (tools.length === 0) {
    const seen = new Set<string>();
    const synthesized: Array<Record<string, unknown>> = [];
    for (const name of request.historyToolNames()) {
      if (typeof name === "string" && name && !seen.has(name)) {
        seen.add(name);
        synthesized.push({
          type: "function",
          function: {
            name,
            description: `Tool: ${name}`,
            parameters: { type: "object", properties: {}, required: [] },
          },
        });
      }
    }
    if (synthesized.length > 0) {
      tools = synthesized;
    }
  }

  const builder = new KiroTurnBuilder(tools, normalizedModel);
  const systemTurnSplit = request.buildTurns(builder);
  const { history, currentMessage } = builder.finish(systemTurnSplit);

  const profileArn = credentials?.providerSpecificData?.profileArn || "";

  let finalContent = currentMessage?.userInputMessage?.content || "";
  // Kiro has no structured-output field and no tool-choice field: a JSON answer (measured
  // 2026-11-10: Sonnet 5, Haiku 5.5, Opus 5.5 answered valid schema JSON 6 of 6 times) and a
  // tool choice are asked for in words, after the message.
  const instructions = [
    kiroToolChoiceInstruction(
      request.toolChoice,
      request.oneToolCall === true,
      request.tools.length > 0
    ),
    request.jsonInstruction,
  ]
    .filter(Boolean)
    .join("\n\n");
  if (instructions) {
    finalContent = finalContent ? `${finalContent}\n\n${instructions}` : instructions;
  }
  // A turn that carries only tool results (the most common turn of an agent session) has no
  // words of the person and none of the gateway's: it gets no time line, which the model would
  // read as the person's whole message (measured on the real service: its thinking called it
  // "just a timestamp, not a new question"). The thinking line alone stays (below): without it
  // the model thought on such a turn only 5 of 10 times; with it, 5 of 5, on task.
  const toolResultsOnly =
    finalContent === "" &&
    Array.isArray(currentMessage?.userInputMessage?.userInputMessageContext?.toolResults) &&
    currentMessage.userInputMessage.userInputMessageContext.toolResults.length > 0;
  // The date only (UTC), no time of day: the line is part of what each turn with words was sent
  // with, and its copy in the next request's history must carry the same text (see below), so it
  // may change once a day, not on every request. Claude Code tells the model the date as well.
  const dateLine = `[Context: Current date is ${new Date().toISOString().slice(0, 10)} (UTC)]`;
  if (!toolResultsOnly) {
    finalContent = `${dateLine}\n\n${finalContent}`;
  }

  const payload: {
    conversationState: {
      chatTriggerType: string;
      conversationId: string;
      currentMessage: {
        userInputMessage: {
          content: string;
          modelId: string;
          origin: string;
          images?: Array<{ format: string; source: { bytes: string } }>;
          userInputMessageContext?: Record<string, unknown>;
        };
      };
      history: unknown[];
    };
    profileArn?: string;
    inferenceConfig?: {
      maxTokens?: number;
      temperature?: number;
      topP?: number;
    };
    additionalModelRequestFields?: {
      thinking?: { type: string; display?: string };
      output_config?: { effort: string };
      max_tokens?: number;
    };
  } = {
    conversationState: {
      chatTriggerType: "MANUAL",
      conversationId: uuidv4(), // We must override this with deterministic ID
      currentMessage: {
        userInputMessage: {
          content: finalContent,
          modelId: normalizedModel,
          origin: "AI_EDITOR",
          ...(currentMessage?.userInputMessage?.images?.length && {
            images: currentMessage.userInputMessage.images,
          }),
          ...(currentMessage?.userInputMessage?.userInputMessageContext && {
            userInputMessageContext: currentMessage.userInputMessage.userInputMessageContext,
          }),
        },
      },
      history: history,
    },
  };

  // Deterministic session caching for Kiro.
  // Skip synthetic placeholder turns ("(empty)" injected for assistant-first
  // conversations or alternating-role gaps) — otherwise unrelated assistant-
  // first chats would all hash to the same uuidv5(empty) and reuse the same
  // upstream Kiro/AWS conversation context, leaking prior state across
  // sessions. See KiroTurnBuilder.finish() for the `__synthetic` marker.
  //
  // Priority 1: Extract first user message from pre-compression body (passed by chatCore before
  // compressContext runs). This keeps conversationId stable even when compression alters content.
  // Priority 2: Deterministic hash from first user message in translated history (fallback).
  const preCompressionBody = credentials?._preCompressionBody as
    Record<string, unknown> | null | undefined;
  const preCompressionMessages = Array.isArray(preCompressionBody?.messages)
    ? preCompressionBody.messages
    : null;
  const preCompressionFirstUser = preCompressionMessages?.find(
    (m: Record<string, unknown> | null) => m?.role === "user"
  );
  const seedFromPreCompression = preCompressionFirstUser
    ? typeof preCompressionFirstUser.content === "string"
      ? preCompressionFirstUser.content
      : Array.isArray(preCompressionFirstUser.content)
        ? (preCompressionFirstUser.content as Array<{ type: string; text?: string } | null>)
            .filter((b) => b?.type === "text")
            .map((b) => b.text || "")
            .join(" ")
        : ""
    : "";
  const firstRealUserTurn = history.find((h) => h?.userInputMessage?.content && !h.__synthetic);
  // Without a history the question itself (not finalContent, which starts with the changing
  // time line) seeds the id, so call 1 and call 2 of a session get the same one.
  const firstContent =
    seedFromPreCompression ||
    firstRealUserTurn?.userInputMessage?.content ||
    currentMessage?.userInputMessage?.content ||
    finalContent;

  // Use uuidv5 with the hash of the system prompt / first message to maintain AWS Builder ID context cache.
  // The seed is hashed as UTF-8 bytes: the 4000-unit cut can split a surrogate pair (an emoji),
  // and uuid's string path throws "URI malformed" on half a pair. For a well-formed seed these
  // are the bytes uuid hashed before, so a running session keeps its id.
  payload.conversationState.conversationId = uuidv5(
    new TextEncoder().encode((firstContent || "").substring(0, 4000)),
    NAMESPACE_KIRO
  );

  if (profileArn) {
    payload.profileArn = profileArn;
  }

  // The Claude models that refuse sampling fields (Claude 5.x, Opus 4.7 and later, Fable,
  // Mythos: the same set the Claude provider strips them for) never get them, with or without
  // an effort. Models that take them (GPT-5.6, the 4.5 models) keep the client's values.
  const samplingAllowed = !modelRefusesSamplingParams(normalizedModel);
  const sendTemperature = samplingAllowed && temperature !== undefined;
  const sendTopP = samplingAllowed && topP !== undefined;
  if (maxTokens || sendTemperature || sendTopP) {
    payload.inferenceConfig = {};
    if (maxTokens) payload.inferenceConfig.maxTokens = maxTokens;
    if (sendTemperature) payload.inferenceConfig.temperature = temperature as number;
    if (sendTopP) payload.inferenceConfig.topP = topP as number;
  }

  // Thinking mode for Claude models on Kiro (ported from javargasm/pi-kiro).
  // Two coordinated signals steer reasoning on the CodeWhisperer surface:
  //   1. a `<thinking_mode>enabled</thinking_mode><max_thinking_length>N</...>`
  //      directive prepended to the user message — makes Claude emit reasoning
  //      INLINE, split back into reasoning by the executor (kiroThinking.ts);
  //   2. top-level `additionalModelRequestFields` (output_config.effort +
  //      thinking:{type:"adaptive"} + a clamped max_tokens), forwarded to AWS by
  //      the Kiro executor's transformRequest allowlist — the graded effort lever,
  //      gated on Kiro's adaptive-thinking allowlist, not supportsReasoning().
  const requestedEffort =
    request.effort ||
    suffixEffort ||
    request.defaultEffort ||
    (modelRequestsThinking ? "high" : "");
  const kiroEffort = kiroEffortForModel(normalizedModel, requestedEffort);
  let toolTurnLine = "";
  let textTurnLine = "";
  if (kiroEffort) {
    // `<thinking_mode>` / `<max_thinking_length>` are Kiro/CodeWhisperer prompt
    // conventions (NOT Anthropic API params); the length is a soft hint (the hard
    // enable signal is `<thinking_mode>`), clamped to the model's thinking cap.
    // The client's max_tokens, clamped to the model's output window (floor 1024); with none,
    // the model's own output window: a request without max_tokens is not bounded by a hidden
    // 32000 (its xhigh thinking was cut to 30976).
    const outputBound = request.maxTokens ?? capMaxOutputTokens(normalizedModel) ?? maxTokens;
    const forwardedMaxTokens =
      outputBound > 0
        ? Math.max(Math.floor(capMaxOutputTokens(normalizedModel, outputBound) ?? outputBound), 1024)
        : 0;
    const budget = request.thinkingBudget;
    const effortLength = capThinkingBudget(
      normalizedModel,
      budget && budget > 0 ? Math.floor(budget) : thinkingLengthForEffort(kiroEffort)
    );
    const thinkingLength = thinkingLengthWithin(
      toolResultsOnly && kiroShortToolTurnEnabled() ? toolTurnThinkingLength(effortLength) : effortLength,
      forwardedMaxTokens
    );
    const directive =
      `<thinking_mode>enabled</thinking_mode>` +
      `<max_thinking_length>${thinkingLength}</max_thinking_length>`;
    // At the start of the content (the executor looks for it there); alone on a turn of tool
    // results only.
    const content = payload.conversationState.currentMessage.userInputMessage.content;
    payload.conversationState.currentMessage.userInputMessage.content = content
      ? `${directive}\n\n${content}`
      : directive;

    // The lines of the earlier turns' copies (below), as each kind of turn was sent.
    const line = (length: number) =>
      `<thinking_mode>enabled</thinking_mode><max_thinking_length>${length}</max_thinking_length>`;
    toolTurnLine = line(
      thinkingLengthWithin(
        kiroShortToolTurnEnabled() ? toolTurnThinkingLength(effortLength) : effortLength,
        forwardedMaxTokens
      )
    );
    textTurnLine = line(thinkingLengthWithin(effortLength, forwardedMaxTokens));

    const fields: {
      output_config: { effort: string };
      thinking: { type: string; display: string };
      max_tokens?: number;
    } = {
      output_config: { effort: kiroEffort },
      thinking: { type: "adaptive", display: "summarized" },
    };
    if (forwardedMaxTokens > 0) fields.max_tokens = forwardedMaxTokens;
    payload.additionalModelRequestFields = fields;

    // Adaptive-only Claude models (Opus 4.7/4.8, Sonnet 5, Fable 5) reject a
    // non-default temperature / top_p with a 400 while thinking is active, so
    // strip both. Drop inferenceConfig entirely if nothing else remains.
    if (payload.inferenceConfig) {
      delete payload.inferenceConfig.temperature;
      delete payload.inferenceConfig.topP;
      if (Object.keys(payload.inferenceConfig).length === 0) {
        delete payload.inferenceConfig;
      }
    }
  }

  // Kiro reuses a prompt only when the new request starts with the earlier one byte for byte, up
  // to the end of the earlier request's current message; one message that differs makes the whole
  // request cold (measured on the real service: 11.7 to 12.3 credits per million tokens against
  // 3.3 to 4.3). So each earlier turn's copy is given the lines it was sent with as the current
  // message: a turn of tool results only the thinking line alone; a turn with words the thinking
  // line and the date line before its text. Both are known again from this request (the effort,
  // max_tokens, the day); when one changed, the request is read cold once. The lines after the
  // text (a tool choice or format instruction) belong to their own request and are not repeated.
  // After the conversation id, which is seeded from the plain text.
  for (const item of history) {
    const user = item?.userInputMessage;
    if (!user || item.__synthetic || typeof user.content !== "string") continue;
    const toolResults = user.userInputMessageContext?.toolResults;
    if (user.content === "" && Array.isArray(toolResults) && toolResults.length > 0) {
      if (toolTurnLine) user.content = toolTurnLine;
    } else {
      const sent = `${dateLine}\n\n${user.content}`;
      user.content = textTurnLine ? `${textTurnLine}\n\n${sent}` : sent;
    }
  }

  // Kiro ignores `inferenceConfig.maxTokens` and has no stop sequences (measured 2026-11-10:
  // max 1 still answers in full). The executor applies both to the answer itself; this field
  // never leaves TRouteAI (the executor's transformRequest only forwards Kiro's own fields).
  const clientStop = request.clientStop;
  const clientMaxTokens = request.clientMaxTokens;
  if (clientStop.length > 0 || clientMaxTokens > 0) {
    (payload as Record<string, unknown>)._clientLimits = {
      ...(clientStop.length > 0 ? { stop: clientStop } : {}),
      ...(clientMaxTokens > 0 ? { maxTokens: Math.floor(clientMaxTokens) } : {}),
    };
  }

  // Thinking switched off by the client (`reasoning_effort: "none"`, Anthropic
  // `thinking: {type: "disabled"}`). Kiro's schema only knows "adaptive" (a "disabled" value
  // gets 400), and without any field Opus 5.5 thinks by itself: measured 2026-11-10 on a
  // 140 KB prompt, 8.5-10.5 s with a reasoning block against 4.9 s with the lowest effort and
  // hidden thinking. So that is what "off" becomes; every model of the table accepts it.
  if (!kiroEffort && !requestedEffort && request.thinkingOff) {
    if (supportsKiroAdaptiveThinking(normalizedModel)) {
      payload.additionalModelRequestFields = {
        output_config: { effort: "low" },
        thinking: { type: "adaptive", display: "omitted" },
      };
      if (payload.inferenceConfig) {
        delete payload.inferenceConfig.temperature;
        delete payload.inferenceConfig.topP;
        if (Object.keys(payload.inferenceConfig).length === 0) delete payload.inferenceConfig;
      }
    }
  }

  // The format the executor answers in: an Anthropic event stream for the Claude translator's
  // requests. Like `_clientLimits`, it never leaves TRouteAI.
  if (request.answerFormat) {
    (payload as Record<string, unknown>)._answerFormat = request.answerFormat;
  }

  return payload;
}
