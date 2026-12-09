/**
 * Claude Messages to Kiro request translator: one step from Anthropic's request to Kiro's
 * (AWS CodeWhisperer generateAssistantResponse), with no OpenAI request in between. The Claude
 * blocks are read by helpers/claudeRequestParts.ts (shared with claude-to-openai.ts) and every
 * Kiro rule comes from openai-to-kiro/kiroTurns.ts and kiroPayload.ts (shared with
 * openai-to-kiro.ts), so a Claude request reaches Kiro as it did through the OpenAI format,
 * except where that step lost something:
 * - a failed tool result (`is_error`) reaches Kiro as a toolResult with status "error";
 * - `thinking: {type: "adaptive"}` without an effort asks for Anthropic's default effort (high)
 *   when the model id names none;
 * - the client's own `max_tokens` is the limit the executor applies to the answer (the OpenAI
 *   step raised it to 32000 when tools were present, a rule for upstreams that cut tool calls);
 * The request is marked (`_answerFormat`) so the executor answers in Anthropic events.
 * TROUTEAI_KIRO_CLAUDE_DIRECT=0 sends Claude requests through the OpenAI format again
 * (config/kiroClaudeDirect.ts).
 */
import { register } from "../registry.ts";
import { FORMATS } from "../formats.ts";
import { adjustMaxTokens } from "../helpers/maxTokensHelper.ts";
import {
  anthropicClientToolSchema,
  claudeReasoningEffort,
  claudeThinkingBudget,
  claudeSystemText,
  normalizeToolSchema,
  readClaudeContent,
  type ClaudeContentPart,
} from "../helpers/claudeRequestParts.ts";
import {
  INTERRUPTED_TOOL_RESULT,
  fillMissingToolResults,
  regroupToolResults,
} from "../helpers/toolResultOrder.ts";
import { serializeToolResultContent } from "./openai-to-kiro/messageHelpers.ts";
import {
  KIRO_EMPTY_PLACEHOLDER,
  isKiroEmptyPlaceholder,
  kiroSystemTurnSplit,
  wrapSystemReminder,
  type KiroToolUseInput,
  type KiroTurnBuilder,
} from "./openai-to-kiro/kiroTurns.ts";
import {
  assembleKiroPayload,
  kiroEffortLevel,
  kiroJsonInstruction,
  type KiroToolChoice,
} from "./openai-to-kiro/kiroPayload.ts";

type JsonRecord = Record<string, unknown>;
type Thinking = { text: string; signature: string; redacted: string };

/**
 * One turn of the conversation as Kiro needs it, in the order of the Claude messages: a tool
 * result, the user side of a message (text and image URLs, or the system prompt), or an
 * assistant message.
 */
type Turn =
  | { role: "tool"; toolUseId: unknown; text: string; isError: boolean }
  | { role: "user" | "system"; text: string; images: string[] }
  | { role: "assistant"; text: string; toolUses: KiroToolUseInput[]; thinking: Thinking | null };

/**
 * A text part's text. The Messages API takes only a string here; anything else reads as empty
 * (through the OpenAI format a nested array of blocks was read as content by accident).
 */
function partText(part: ClaudeContentPart): string {
  return part.type === "text" && typeof part.text === "string" ? part.text : "";
}

/** User-side text of a message's parts: one text part as it is, else the text parts by line. */
function userText(parts: ClaudeContentPart[]): string {
  if (parts.length === 1 && parts[0].type === "text") return partText(parts[0]);
  return parts
    .filter((p) => p.type === "text")
    .map(partText)
    .join("\n");
}

/**
 * Assistant text of a message's parts (images in an assistant turn are not sent). A text block
 * that is only "(empty)" is a copy of the gateway's own filler and is left out (kiroTurns.ts).
 */
function assistantText(parts: ClaudeContentPart[]): string {
  return parts
    .filter((p) => p.type === "text")
    .map(partText)
    .filter((text) => !isKiroEmptyPlaceholder(text))
    .join("\n")
    .trim();
}

function imagesOf(parts: ClaudeContentPart[]): string[] {
  return parts.flatMap((p) => (p.type === "image" ? [p.url] : []));
}

/** The turns one Claude message becomes (none for a message with nothing Kiro can take). */
function messageTurns(msg): Turn[] {
  const role =
    msg.role === "user" || msg.role === "tool"
      ? "user"
      : msg.role === "system"
        ? "system"
        : "assistant";

  if (typeof msg.content === "string") {
    return role === "assistant"
      ? [
          {
            role,
            text: isKiroEmptyPlaceholder(msg.content) ? "" : msg.content.trim(),
            toolUses: [],
            thinking: null,
          },
        ]
      : [{ role, text: msg.content, images: [] }];
  }
  if (!Array.isArray(msg.content)) return [];

  const read = readClaudeContent(msg.content, {
    keepThinkingSignature: true,
    documentsAsText: true,
  });
  const thinking: Thinking | null =
    read.reasoningContent !== null
      ? {
          text: read.reasoningContent,
          signature: read.reasoningSignature,
          redacted: read.reasoningRedacted,
        }
      : null;

  // Tool results come first and the message's own text and images after them, whatever the
  // block order: Kiro keeps them apart anyway (toolResults and the user text of one turn).
  if (read.toolResults.length > 0) {
    const turns: Turn[] = read.toolResults.map((tr) => ({
      role: "tool",
      toolUseId: tr.toolUseId,
      text: tr.content,
      isError: tr.isError,
    }));
    if (read.parts.length > 0) {
      turns.push({ role: "user", text: userText(read.parts), images: imagesOf(read.parts) });
    }
    return turns;
  }

  if (read.toolCalls.length > 0) {
    return [
      {
        role: "assistant",
        text: read.parts.length > 0 ? assistantText(read.parts) : "",
        toolUses: read.toolCalls.map((tc) => ({ id: tc.id, name: tc.name, input: tc.arguments })),
        thinking,
      },
    ];
  }

  if (read.parts.length > 0 || msg.content.length === 0) {
    return role === "assistant"
      ? [
          {
            role,
            text: assistantText(read.parts),
            toolUses: [],
            thinking: read.parts.length > 0 ? thinking : null,
          },
        ]
      : [{ role, text: userText(read.parts), images: imagesOf(read.parts) }];
  }

  // Thinking only (an assistant turn whose text was empty).
  if (thinking && role === "assistant") {
    return [{ role, text: "", toolUses: [], thinking }];
  }
  return [];
}

const TOOL_TURNS = {
  callIds: (turn: Turn) =>
    turn.role === "assistant" && turn.toolUses.length > 0 ? turn.toolUses.map((u) => u.id) : null,
  isResult: (turn: Turn) => turn.role === "tool",
  resultId: (turn: Turn) => (turn.role === "tool" ? turn.toolUseId : undefined),
};

/** The Claude request's turns in Kiro's order: tool results right after their tool uses. */
function requestTurns(body): Turn[] {
  let turns: Turn[] = [];
  const system = body.system ? claudeSystemText(body.system) : "";
  if (system) turns.push({ role: "system", text: system, images: [] });
  if (body.messages && Array.isArray(body.messages)) {
    for (const msg of body.messages) turns.push(...messageTurns(msg));
  }
  turns = regroupToolResults(turns, TOOL_TURNS);
  // A call without a result was interrupted: a failed result that says so.
  fillMissingToolResults(turns, TOOL_TURNS, (id): Turn => ({
    role: "tool",
    toolUseId: id,
    text: INTERRUPTED_TOOL_RESULT,
    isError: true,
  }));
  return turns;
}

/** Feed the turns to the Kiro builder; returns the system-turn split (see kiroSystemTurnSplit). */
function feedTurns(turns: Turn[], builder: KiroTurnBuilder): number {
  const systemTurnSplit = kiroSystemTurnSplit(turns.map((t) => t.role));
  // The gateway's own answer after the system turn (not a copy from the client: it is kept).
  const systemAnswer: Turn = { role: "assistant", text: "", toolUses: [], thinking: null };
  const walked: Turn[] =
    systemTurnSplit > 0
      ? [...turns.slice(0, systemTurnSplit), systemAnswer, ...turns.slice(systemTurnSplit)]
      : turns;

  for (const turn of walked) {
    // Kiro has no `system` or `tool` role: both are user turns.
    builder.setRole(turn.role === "system" || turn.role === "tool" ? "user" : turn.role);
    if (turn.role === "tool") {
      builder.addToolResult(
        turn.toolUseId,
        turn.isError ? "error" : "success",
        serializeToolResultContent(turn.text)
      );
    } else if (turn === systemAnswer) {
      builder.addSystemTurnAnswer();
    } else if (turn.role === "assistant") {
      if (turn.thinking) builder.offerThinking(turn.thinking);
      if (turn.text) builder.addAssistantText(turn.text);
      // A long tool name is shortened by the builder, as in the tool list (kiroTurns.ts).
      if (turn.toolUses.length > 0) builder.addToolUses(turn.toolUses);
    } else {
      for (const url of turn.images) builder.addImageUrl(url);
      // The system prompt in <system-reminder> tags, so the model can tell it from what the
      // user typed.
      if (turn.text) {
        builder.addUserText(turn.role === "system" ? wrapSystemReminder(turn.text) : turn.text);
      }
    }
  }
  return systemTurnSplit;
}

/** Claude's tools as Kiro tool specs take them (a tool without a name is left out). */
function kiroTools(tools): JsonRecord[] {
  if (!tools || !Array.isArray(tools)) return [];
  return tools
    .map((tool): JsonRecord | null => {
      if (!tool || typeof tool !== "object" || Array.isArray(tool)) return null;
      const name = typeof tool.name === "string" ? tool.name.trim() : "";
      if (!name) return null;
      return {
        name,
        description: typeof tool.description === "string" ? tool.description : "",
        input_schema: anthropicClientToolSchema(tool) ?? normalizeToolSchema(tool.input_schema),
      };
    })
    .filter((tool): tool is JsonRecord => Boolean(tool));
}

/**
 * The instruction for Claude's structured output (`output_config.format`): Kiro has no format
 * field (its request schema allows thinking / effort / max_tokens only).
 */
function jsonInstruction(body): string {
  // `output_format` is the older (beta) name of the same field.
  const format = body.output_config?.format ?? body.output_format;
  if (!format || typeof format !== "object") return "";
  if (format.type === "json_schema" && format.schema) {
    return kiroJsonInstruction("json_schema", format.schema);
  }
  if (format.type === "json_object" || format.type === "json") {
    return kiroJsonInstruction("json_object");
  }
  return "";
}

/** Claude's `tool_choice` (auto, any, tool with a name, none) as Kiro's instruction takes it. */
function claudeToolChoice(choice): KiroToolChoice | undefined {
  if (!choice || typeof choice !== "object") return undefined;
  if (choice.type === "any" || choice.type === "none") return { kind: choice.type };
  if (choice.type === "tool" && typeof choice.name === "string" && choice.name) {
    return { kind: "tool", name: choice.name };
  }
  return undefined;
}

export function claudeToKiroRequest(model, body, stream, credentials) {
  void stream;
  // The Claude side is read first, as before (an image given by file id is refused here).
  const turns = requestTurns(body);
  const tools = kiroTools(body.tools);
  const reasoningEffort = claudeReasoningEffort(body, true);
  const stop = body.stop_sequences;
  return assembleKiroPayload(
    model,
    {
      tools,
      historyToolNames: () =>
        tools.length === 0
          ? turns.flatMap((t) =>
              t.role === "assistant" ? t.toolUses.map((u) => u.name as string) : []
            )
          : [],
      buildTurns: (builder) => feedTurns(turns, builder),
      maxTokens: body.max_tokens ? adjustMaxTokens(body) : undefined,
      temperature: body.temperature,
      topP: body.top_p,
      jsonInstruction: jsonInstruction(body),
      toolChoice: claudeToolChoice(body.tool_choice),
      oneToolCall: body.tool_choice?.disable_parallel_tool_use === true,
      // Kiro's effort table decides what the model gets (kiroEffortForModel).
      effort: reasoningEffort !== undefined ? kiroEffortLevel(reasoningEffort) : "",
      thinkingBudget: claudeThinkingBudget(body),
      // Adaptive thinking that names no effort at all is Anthropic's default, high, unless the
      // model id names one (`-low` ... `-max`).
      defaultEffort:
        reasoningEffort === undefined && body.thinking?.type === "adaptive" ? "high" : "",
      thinkingOff: reasoningEffort === "none",
      clientStop: (Array.isArray(stop) ? stop : [stop]).filter(
        (s: unknown): s is string => typeof s === "string" && s.length > 0
      ),
      // A max_tokens below 1 (the Messages API refuses it) is 1, as the OpenAI step made it.
      clientMaxTokens: body.max_tokens ? Math.max(1, Number(body.max_tokens)) : NaN,
      answerFormat: FORMATS.CLAUDE,
    },
    credentials
  );
}

register(FORMATS.CLAUDE, FORMATS.KIRO, claudeToKiroRequest, null);
