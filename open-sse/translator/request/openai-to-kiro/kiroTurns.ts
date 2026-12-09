/**
 * Kiro's conversation (`conversationState.history` + `currentMessage`) built from the client's
 * turns, with every rule Kiro's request schema needs. The OpenAI translator (openai-to-kiro.ts)
 * and the Claude translator (claude-to-kiro.ts) each walk their own message format and feed this
 * builder, so each Kiro rule exists once:
 * - a user turn holds text, images and the results of one tool turn; an assistant turn holds
 *   text, tool uses and earlier signed (or redacted) thinking;
 * - placeholders ("(empty)", "...") where Kiro wants a turn that the client did not send;
 * - the tool schema on the first user turn (long descriptions as documentation text) and on the
 *   current message;
 * - alternating roles, a user turn first, no tool use without its result, no result without
 *   its tool use;
 * - the system prompt as its own first turn (`splitSystemTurn`), marked so the conversation id
 *   still comes from the real first question.
 */
import { v5 as uuidv5 } from "uuid";
import { getResolvedModelCapabilities } from "@/lib/modelCapabilities";
import { ImageInputError, modelCannotSeeMessage } from "../../../utils/imageInput.ts";
import { TOOL_ERROR_MARKER, normalizeKiroToolSchema, parseToolInput } from "./messageHelpers.ts";
import { kiroToolName } from "../../../utils/kiroSanitizer.ts";
import { invalidRequestError } from "../../helpers/claudeRequestParts.ts";

export type KiroImage = { format: string; source: { bytes: string } };
type KiroToolResult = { toolUseId: unknown; status: string; content: Array<{ text: string }> };
type KiroReasoning = { text: string; signature: string } | { redacted: string };
/** A tool use as the client sent it: Kiro gets `{toolUseId, name, input}`. */
export type KiroToolUseInput = { id?: unknown; name: unknown; input: unknown };

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Kiro's loose wire shapes
type KiroHistoryItem = Record<string, any>;

/**
 * Wrap system-prompt content in <system-reminder> tags before it is merged into
 * a Kiro user message. Kiro/CodeWhisperer has no `system` role, so without this
 * the system prompt would appear as raw user text.
 */
export function wrapSystemReminder(text: string): string {
  return `<system-reminder>\n${text}\n</system-reminder>`;
}

/** Kiro answers 400 for a `toolSpecification.description` longer than this. */
const KIRO_TOOL_DESC_MAX = 10000;

/**
 * Kiro `toolSpecification` entries for the client's tools. A description over
 * KIRO_TOOL_DESC_MAX is replaced by a pointer and handed back as documentation text, which the
 * caller puts into a message's content (never as an extra field on the message: Kiro rejects
 * unknown fields).
 */
export function buildKiroToolSpecs(tools): {
  specs: Array<Record<string, unknown>>;
  docs: string;
} {
  const docs: string[] = [];
  const specs = tools.map((t) => {
    if (t == null) throw invalidRequestError("Invalid request: tools holds a null entry.");
    const name = t.function?.name || t.name;
    let description = t.function?.description || t.description || "";
    if (typeof description !== "string") {
      throw invalidRequestError("Invalid request: the description of a tool is not text.");
    }
    if (!description.trim()) description = `Tool: ${name}`;
    if (description.length > KIRO_TOOL_DESC_MAX) {
      docs.push(`## Tool: ${name}\n\n${description}`);
      description = `[Full documentation in system prompt under '## Tool: ${name}']`;
    }
    return {
      toolSpecification: {
        name,
        description,
        inputSchema: {
          json: normalizeKiroToolSchema(
            t.function?.parameters || t.parameters || t.input_schema || {}
          ),
        },
      },
    };
  });
  return { specs, docs: docs.join("\n\n---\n\n") };
}

/**
 * Kiro caches a prompt prefix up to a message boundary (measured 2026-11-10 with a 140 KB
 * prompt sent again: 47% fewer credits on Sonnet 5, 66-72% on Opus 5.5). A system prompt in a
 * request without earlier turns (Claude Code's auto-mode check, session titles, a subagent's
 * first call) used to land in the current message together with the question and the time
 * line, so it was never cached. As its own first turn it is, whatever the question.
 * Every request with a system prompt gets it as its own first turn (measured 2026-11-10,
 * kiro-session-cache-probe.mts: a session's second call then reuses the first call's cached
 * system prompt, 0.075 instead of 0.135 credits on Sonnet 5; before, only calls without an
 * assistant turn were split). TROUTEAI_KIRO_SPLIT_SYSTEM=first restores the old rule.
 *
 * `roles` are the roles of the client's messages in order (the system prompt included as
 * "system" messages). Returns the number of leading system messages the "(empty)" answer goes
 * after, or 0 for no split.
 */
export function kiroSystemTurnSplit(roles: readonly unknown[]): number {
  const firstNonSystem = roles.findIndex((role) => role !== "system");
  const split =
    firstNonSystem > 0 &&
    (process.env.TROUTEAI_KIRO_SPLIT_SYSTEM !== "first" ||
      !roles.some((role) => role === "assistant"));
  return split ? firstNonSystem : 0;
}

/**
 * The text the gateway writes for an assistant turn that has no text of its own. The model sees
 * many of its earlier turns as this text plus a tool use, and copies it: it starts writing
 * "(empty)" as real text before its next tool call, and the client sends that back as real text.
 */
export const KIRO_EMPTY_PLACEHOLDER = "(empty)";

/**
 * Is this assistant text block only the placeholder? Such a block was copied from the gateway's
 * own filler and is not sent back: the turn then gets the same filler it would get with no text,
 * so the copy Kiro has cached for that turn does not change.
 */
export function isKiroEmptyPlaceholder(text: unknown): boolean {
  return typeof text === "string" && text.trim() === KIRO_EMPTY_PLACEHOLDER;
}

/**
 * The content of an earlier assistant turn that carries tool uses and no text.
 * `TROUTEAI_KIRO_TOOL_TURN_TEXT` sets it: unset (the default) keeps "(empty)", `none` sends an
 * empty content, any other value (at most 40 characters) is sent as it is. Read on every request.
 * Whether Kiro takes an empty assistant content, and which text the model does not copy, is
 * measured with a real account before the default changes.
 */
export function kiroToolTurnText(env: NodeJS.ProcessEnv = process.env): string {
  const value = String(env.TROUTEAI_KIRO_TOOL_TURN_TEXT ?? "").trim();
  if (!value || value.length > 40) return KIRO_EMPTY_PLACEHOLDER;
  return value.toLowerCase() === "none" ? "" : value;
}

type KiroOrphanToolResult = {
  toolUseId?: unknown;
  status?: string;
  content?: Array<{ text?: string }>;
};

/**
 * The text for a tool result that cannot go to Kiro as a toolResults entry. The status is lost
 * with the entry, so a failed run says so on its first line.
 */
function orphanToolResultText(result: KiroOrphanToolResult): string {
  const id = typeof result?.toolUseId === "string" ? result.toolUseId : "";
  const text = Array.isArray(result?.content)
    ? result.content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("\n")
    : "";
  const body = result?.status === "error" ? `${TOOL_ERROR_MARKER}\n${text}` : text;
  return id ? `[Tool Result (${id})]\n${body}` : `[Tool Result]\n${body}`;
}

/**
 * Keep in `toolResults` only the results that answer a tool use of `previousTurn`, one per tool
 * use; the others are appended to the message text, in their order.
 */
function demoteUnpairedToolResults(
  userInputMessage: KiroHistoryItem,
  previousTurn: KiroHistoryItem | undefined
): void {
  const context = userInputMessage.userInputMessageContext;
  const toolUses = previousTurn?.assistantResponseMessage?.toolUses;
  const useIds = new Set<unknown>(
    Array.isArray(toolUses) ? toolUses.map((use) => use?.toolUseId) : []
  );
  const paired: KiroOrphanToolResult[] = [];
  const unpaired: KiroOrphanToolResult[] = [];
  // One result per tool use: a second one with the same id (a result the client sent twice, or the
  // gateway's placeholder and the late real result) is text too, so both texts are kept and the
  // call has one answer.
  const pairedIds = new Set<string>();
  for (const result of context.toolResults as KiroOrphanToolResult[]) {
    const id = result?.toolUseId;
    if (typeof id === "string" && id && useIds.has(id) && !pairedIds.has(id)) {
      pairedIds.add(id);
      paired.push(result);
    } else unpaired.push(result);
  }
  if (unpaired.length === 0) return;

  const texts = unpaired.map(orphanToolResultText).join("\n\n");
  const originalContent = userInputMessage.content || "";
  userInputMessage.content = originalContent ? `${originalContent}\n\n${texts}` : texts;
  if (paired.length > 0) {
    context.toolResults = paired;
    return;
  }
  delete context.toolResults;
  if (Object.keys(context).length === 0) delete userInputMessage.userInputMessageContext;
}

const NAMESPACE_KIRO_TOOLUSE = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";

/**
 * The turns of one request as Kiro takes them. The caller sets the role of each client message
 * (`setRole`), adds its parts, and calls `finish()` at the end.
 */
export class KiroTurnBuilder {
  /** The role whose parts are pending (`null` after a tool-use turn closed it). */
  currentRole: unknown = null;
  private history: KiroHistoryItem[] = [];
  private pendingUserContent: string[] = [];
  private pendingAssistantContent: string[] = [];
  private pendingToolResults: KiroToolResult[] = [];
  // Assistant text that arrived between the results of one tool turn. Kiro wants all results
  // of a tool turn in one user message (otherwise 400 "Expected toolResult blocks"), so the text
  // waits and becomes its own assistant turn right after the results.
  private deferredAssistantContent: string[] = [];
  private pendingImages: KiroImage[] = [];
  // Earlier reasoning for the next assistant history entry: signed text, or Kiro's encrypted
  // (redacted) reasoning.
  private pendingReasoning: KiroReasoning | null = null;
  private toolsAttached = false;
  // Kiro serves models that see (Claude, GPT-5.6) and text-only ones (DeepSeek, MiniMax, GLM,
  // Qwen Coder). The capability data decides; a model whose data says it cannot see gets an error
  // naming it, never a request with the images quietly left out.
  private readonly modelSeesImages: boolean;

  constructor(
    private readonly tools,
    private readonly model
  ) {
    this.modelSeesImages =
      getResolvedModelCapabilities({ provider: "kiro", model: String(model || "") })
        .supportsVision !== false;
  }

  /** A new client message: its role closes the pending turn of another role. */
  setRole(role: unknown): void {
    if (role !== this.currentRole && this.currentRole !== null) {
      this.flushPending();
    }
    this.currentRole = role;
  }

  addUserText(text: string): void {
    this.pendingUserContent.push(text);
  }

  addToolResult(toolUseId: unknown, status: string, text: string): void {
    this.pendingToolResults.push({ toolUseId, status, content: [{ text }] });
  }

  /** Inside a user turn that already holds tool results. */
  inToolResultTurn(): boolean {
    return this.currentRole === "user" && this.pendingToolResults.length > 0;
  }

  /** Assistant text held back until the open tool-result batch is complete. */
  deferAssistantText(text: string): void {
    if (isKiroEmptyPlaceholder(text)) return;
    this.deferredAssistantContent.push(text);
  }

  hasDeferredAssistantText(): boolean {
    return this.deferredAssistantContent.length > 0;
  }

  /** Close the pending turn now; the next message opens a new one whatever its role. */
  closeTurn(): void {
    this.flushPending();
    this.currentRole = null;
  }

  /**
   * The gateway's own "(empty)" answer after the split system turn (kiroSystemTurnSplit). It is
   * kept as it always was, also when the client's next assistant message merges into it, so the
   * bytes Kiro cached for that turn stay the same.
   */
  addSystemTurnAnswer(): void {
    this.pendingAssistantContent.push(KIRO_EMPTY_PLACEHOLDER);
  }

  addAssistantText(text: string): void {
    // A turn whose only text is the placeholder still gets it below (no text at all).
    if (isKiroEmptyPlaceholder(text)) return;
    this.pendingAssistantContent.push(text);
  }

  /**
   * Earlier thinking for the assistant turn being built (one per turn: the first one stays).
   * Signed thinking from an earlier Kiro answer goes back with its signature; unsigned reasoning
   * is not sent (Kiro answers 400 "thinking.signature: Field required"). Kiro's encrypted
   * reasoning goes back as it came. TROUTEAI_KIRO_SEND_THINKING=0 switches this off (the
   * behaviour before 2026-11-10).
   */
  offerThinking(thinking: { text?: unknown; signature?: unknown; redacted?: unknown }): void {
    if (this.pendingReasoning || process.env.TROUTEAI_KIRO_SEND_THINKING === "0") return;
    if (typeof thinking.signature === "string" && thinking.signature !== "") {
      this.pendingReasoning = {
        text: typeof thinking.text === "string" ? thinking.text : "",
        signature: thinking.signature,
      };
    } else if (typeof thinking.redacted === "string" && thinking.redacted !== "") {
      this.pendingReasoning = { redacted: thinking.redacted };
    }
  }

  /** The assistant turn ends with tool uses: it is closed now and carries them. */
  addToolUses(toolUses: KiroToolUseInput[]): void {
    // Only a turn with no text at all gets the tool-turn text (not the system-turn answer).
    const noText = this.currentRole === "assistant" && this.pendingAssistantContent.length === 0;
    this.flushPending();
    const lastMsg = this.history[this.history.length - 1];
    if (lastMsg?.assistantResponseMessage) {
      if (noText && lastMsg.assistantResponseMessage.content === KIRO_EMPTY_PLACEHOLDER) {
        lastMsg.assistantResponseMessage.content = kiroToolTurnText();
      }
      lastMsg.assistantResponseMessage.toolUses = toolUses.map((use, idx) => ({
        toolUseId: use.id || uuidv5(`${use.name}:${idx}`, NAMESPACE_KIRO_TOOLUSE),
        // The name the tool list gives the tool (sanitizeKiroTools shortens one over 64
        // characters, and the client gets it back whole): every client format, one rule.
        name: typeof use.name === "string" ? kiroToolName(use.name) : use.name,
        input: parseToolInput(use.input),
      }));
    }
    this.currentRole = null;
  }

  /** An image of an OpenAI-shaped part (`image_url`, or `image` with base64 data). */
  addImage(block): boolean {
    if (!block || typeof block !== "object") return false;
    let url = "";
    if (block.type === "image_url") url = block.image_url?.url || "";
    else if (block.type === "image" && typeof block.image === "string") url = block.image;
    else if (block.type === "image" && block.source?.type === "base64") {
      this.addBase64Image(block.source.media_type, block.source.data);
      return true;
    } else if (block.type === "image") {
      throw new ImageInputError(
        "An image in this request has a source Kiro cannot take (only base64 data and image URLs work)."
      );
    } else return false;
    this.addImageUrl(url);
    return true;
  }

  /** Base64 image data with its media type, as Kiro's `{format, source: {bytes}}`. */
  addBase64Image(mediaType: unknown, data: unknown): void {
    if (!this.modelSeesImages) throw new ImageInputError(modelCannotSeeMessage(this.model));
    const format = ((mediaType as string) || "image/jpeg").split("/")[1] || "jpeg";
    if (data) this.pendingImages.push({ format, source: { bytes: data as string } });
  }

  /** An image given by URL: a data URL is carried, any other URL is an error. */
  addImageUrl(url: string): void {
    if (!this.modelSeesImages) throw new ImageInputError(modelCannotSeeMessage(this.model));
    if (!url.startsWith("data:")) {
      // Image URLs are downloaded before translation (inlineRemoteImages); one left here could
      // not be, and Kiro takes inline bytes only.
      throw new ImageInputError("An image given by URL could not be sent; send it as base64 data.");
    }
    const [header, bytes] = url.split(",", 2);
    const mediaType = header.split(";")[0].replace("data:", "");
    const format = mediaType.split("/")[1] || "jpeg";
    if (bytes) this.pendingImages.push({ format, source: { bytes } });
  }

  private flushPending(): void {
    if (this.currentRole === "user") {
      // Kiro accepts an empty user `content` when the turn carries toolResults or
      // images (the agentic tool-loop case), so the "(empty)" placeholder is only
      // needed for a genuinely bare turn. Without this check, a trailing
      // tool-result-only turn (no follow-up user text) would get the literal
      // "(empty)" injected as if the user had typed it, which can confuse Kiro.
      // The person's text goes as sent: its edges (the first line's indentation, a closing
      // newline) are part of it. Only text that is all whitespace counts as no text, as Kiro
      // needs a non-empty content on a turn that carries nothing else.
      const joined = this.pendingUserContent.join("\n\n");
      const text = joined.trim() ? joined : "";
      const hasContext = this.pendingToolResults.length > 0 || this.pendingImages.length > 0;
      const content = text || (hasContext ? "" : "(empty)");
      const userMsg: {
        userInputMessage: {
          content: string;
          modelId: string;
          images?: KiroImage[];
          origin: string;
          userInputMessageContext?: {
            toolResults?: Array<Record<string, unknown>>;
            tools?: Array<Record<string, unknown>>;
          };
        };
      } = {
        userInputMessage: {
          content: content,
          modelId: "",
          origin: "AI_EDITOR",
        },
      };

      if (this.pendingToolResults.length > 0) {
        userMsg.userInputMessage.userInputMessageContext = {
          toolResults: this.pendingToolResults,
        };
      }

      // Attach images to userInputMessage (NOT userInputMessageContext)
      if (this.pendingImages.length > 0) {
        userMsg.userInputMessage.images = this.pendingImages;
      }

      // Add tools to the first emitted user turn. We track a flag instead of
      // relying on `history.length === 0` because the first few messages may
      // be assistant turns (e.g. when role=undefined collapses to a prior
      // assistant turn), in which case the first user flush would already see
      // a non-empty history and lose the tools schema.
      if (this.tools && this.tools.length > 0 && !this.toolsAttached) {
        if (!userMsg.userInputMessage.userInputMessageContext) {
          userMsg.userInputMessage.userInputMessageContext = {};
        }
        const built = buildKiroToolSpecs(this.tools);
        userMsg.userInputMessage.userInputMessageContext.tools = built.specs;
        // The long descriptions go into this first user turn: the system prompt's own turn when
        // there is one (the descriptions point there), which stays the same for the whole
        // session, so Kiro caches it. They used to ride on the current message only and were
        // lost in every conversation with history (Claude Code's Bash tool: 10,748 characters).
        if (built.docs) {
          userMsg.userInputMessage.content = `${userMsg.userInputMessage.content}\n\n# Tool Documentation\n\n${built.docs}`;
        }
        this.toolsAttached = true;
      }

      this.history.push(userMsg);
      this.pendingUserContent = [];
      this.pendingToolResults = [];
      this.pendingImages = [];

      // The tool-result batch is closed: the text held back from inside it follows as its own
      // assistant turn.
      if (this.deferredAssistantContent.length > 0) {
        this.history.push({
          assistantResponseMessage: {
            content: this.deferredAssistantContent.join("\n\n").trim() || "(empty)",
          },
        });
        this.deferredAssistantContent = [];
      }
    } else if (this.currentRole === "assistant") {
      const content = this.pendingAssistantContent.join("\n\n").trim() || "(empty)";
      const reasoning = this.pendingReasoning;
      // Earlier thinking goes back with its signature, in the shape of AWS's CodeWhisperer
      // AssistantResponseMessage.reasoningContent (one per message). Kiro checks the signature
      // and hands the block to the model (measured 2026-11-10).
      const assistantMsg = {
        assistantResponseMessage: {
          content: content,
          ...(reasoning
            ? {
                reasoningContent:
                  "redacted" in reasoning
                    ? { redactedContent: reasoning.redacted }
                    : { reasoningText: reasoning },
              }
            : {}),
        },
      };
      this.history.push(assistantMsg);
      this.pendingAssistantContent = [];
      this.pendingReasoning = null;
    }
  }

  /**
   * The finished conversation. `systemTurnSplit` is what kiroSystemTurnSplit() returned for the
   * messages the caller walked (the "(empty)" answer after the system prompt is the caller's).
   */
  finish(systemTurnSplit: number): {
    history: KiroHistoryItem[];
    currentMessage: KiroHistoryItem;
    toolsAttached: boolean;
  } {
    const tools = this.tools;
    const model = this.model;
    // Flush remaining
    if (this.currentRole !== null) {
      this.flushPending();
    }
    const history = this.history;
    let currentMessage: KiroHistoryItem;

    // Kiro requires currentMessage to be a user turn. If the request ends with a
    // user turn, move that final turn into currentMessage. If it ends with an
    // assistant/tool turn, synthesize a neutral filler ("...") instead of the
    // literal "Continue", which Kiro can read as a real instruction.
    if (history.length > 0 && history[history.length - 1].userInputMessage) {
      currentMessage = history.pop();
    } else {
      currentMessage = {
        userInputMessage: {
          content: "...",
          modelId: model,
        },
      };
    }

    // Promote the tools schema to currentMessage. Tools may have been attached
    // to any user turn in history (e.g. when the first message was assistant or
    // had an undefined role, the first user flush lands further down). Scan the
    // whole history so we never lose the schema.
    if (!currentMessage?.userInputMessage?.userInputMessageContext?.tools) {
      const carrier = history.find(
        (item) => item?.userInputMessage?.userInputMessageContext?.tools
      );
      if (carrier?.userInputMessage?.userInputMessageContext?.tools) {
        if (!currentMessage.userInputMessage.userInputMessageContext) {
          currentMessage.userInputMessage.userInputMessageContext = {};
        }
        currentMessage.userInputMessage.userInputMessageContext.tools =
          carrier.userInputMessage.userInputMessageContext.tools;
      }
    }

    // Fallback: if the schema was never attached to any user turn (e.g. the
    // input contained no user messages and currentMessage is a synthesized
    // neutral-filler turn), attach the provided tools directly to currentMessage so
    // Kiro still sees the schema it needs to validate assistant.toolUses in
    // history.
    if (
      !this.toolsAttached &&
      tools &&
      tools.length > 0 &&
      !currentMessage?.userInputMessage?.userInputMessageContext?.tools
    ) {
      if (!currentMessage.userInputMessage.userInputMessageContext) {
        currentMessage.userInputMessage.userInputMessageContext = {};
      }
      // Same specs as on the first user turn: a description over the limit would get a 400 here
      // too, so its text goes into this message's content instead.
      const built = buildKiroToolSpecs(tools);
      currentMessage.userInputMessage.userInputMessageContext.tools = built.specs;
      if (built.docs) {
        const content = currentMessage.userInputMessage.content || "";
        currentMessage.userInputMessage.content = `${content}\n\n# Tool Documentation\n\n${built.docs}`;
      }
      this.toolsAttached = true;
    }

    // Clean up history for Kiro API compatibility
    history.forEach((item) => {
      if (item.userInputMessage?.userInputMessageContext?.tools) {
        delete item.userInputMessage.userInputMessageContext.tools;
      }

      if (
        item.userInputMessage?.userInputMessageContext &&
        Object.keys(item.userInputMessage.userInputMessageContext).length === 0
      ) {
        delete item.userInputMessage.userInputMessageContext;
      }

      if (item.userInputMessage && !item.userInputMessage.modelId) {
        item.userInputMessage.modelId = model;
      }

      // Kiro API requires `origin` on every userInputMessage
      if (item.userInputMessage && !item.userInputMessage.origin) {
        item.userInputMessage.origin = "AI_EDITOR";
      }
    });

    // Kiro expects history to alternate between user and assistant turns. After
    // normalizing `system`/`tool` roles into `userInputMessage`, the history can
    // contain adjacent user turns, which Kiro can reject. Merge consecutive
    // `userInputMessage` entries by concatenating their content and preserving
    // any attached `userInputMessageContext` (e.g. accumulated toolResults).
    //
    // Why this is not redundant with the per-role grouping of setRole(): a
    // tool-use turn resets `currentRole = null` after emitting `toolUses`. Any
    // following `tool` role (normalized to user) and a subsequent `user` role
    // therefore each open their own flush, producing two adjacent
    // `userInputMessage` entries in history. This pass collapses those.
    const mergedHistory: KiroHistoryItem[] = [];
    for (const item of history) {
      const previous = mergedHistory[mergedHistory.length - 1];
      if (item.userInputMessage && previous?.userInputMessage) {
        const previousContent = previous.userInputMessage.content || "";
        const currentContent = item.userInputMessage.content || "";
        previous.userInputMessage.content = previousContent
          ? `${previousContent}\n\n${currentContent}`
          : currentContent;

        if (item.userInputMessage.userInputMessageContext) {
          const previousContext = previous.userInputMessage.userInputMessageContext || {};
          const nextContext = item.userInputMessage.userInputMessageContext;
          const mergedContext: Record<string, unknown> = { ...previousContext };

          for (const [key, value] of Object.entries(nextContext)) {
            const existing = (previousContext as Record<string, unknown>)[key];
            if (Array.isArray(existing) && Array.isArray(value)) {
              mergedContext[key] = [...existing, ...value];
            } else {
              mergedContext[key] = value;
            }
          }

          previous.userInputMessage.userInputMessageContext = mergedContext;
        }
      } else if (item.assistantResponseMessage && previous?.assistantResponseMessage) {
        // Kiro API also rejects consecutive assistant messages. Merge them.
        const previousContent = previous.assistantResponseMessage.content || "";
        const currentContent = item.assistantResponseMessage.content || "";
        previous.assistantResponseMessage.content = previousContent
          ? `${previousContent}\n\n${currentContent}`
          : currentContent;

        if (item.assistantResponseMessage.toolUses) {
          const existingToolUses = previous.assistantResponseMessage.toolUses || [];
          previous.assistantResponseMessage.toolUses = [
            ...existingToolUses,
            ...item.assistantResponseMessage.toolUses,
          ];
        }
        // One reasoningContent per message: the first one stays.
        if (
          item.assistantResponseMessage.reasoningContent &&
          !previous.assistantResponseMessage.reasoningContent
        ) {
          previous.assistantResponseMessage.reasoningContent =
            item.assistantResponseMessage.reasoningContent;
        }
      } else {
        mergedHistory.push(item);
      }
    }

    // Ensure first message is user. Kiro API requires conversations to start
    // with a user message (fixes "Improperly formed request" for assistant-first).
    if (mergedHistory.length > 0 && mergedHistory[0].assistantResponseMessage) {
      const syntheticUserTurn = {
        userInputMessage: {
          content: "(empty)",
          modelId: model,
          origin: "AI_EDITOR",
        },
      };
      // Mark as synthetic (non-enumerable so it doesn't leak to upstream JSON)
      // so conversationId derivation can skip it — otherwise every
      // assistant-first conversation collapses onto the same uuidv5(empty)
      // namespace and leaks AWS Builder ID context across unrelated sessions.
      Object.defineProperty(syntheticUserTurn, "__synthetic", {
        value: true,
        enumerable: false,
        configurable: true,
      });
      mergedHistory.unshift(syntheticUserTurn);
    }

    // Kiro checks that every toolResults entry answers a tool use of the assistant turn right
    // before it. An entry that does not (a truncated history, a stray or repeated result, an
    // assistant turn that is missing) goes into the message text, so its content is kept and only
    // the pairing is dropped. This runs before the tool uses are checked below: a tool use whose
    // only result was not next to it is then left without one, and is dropped too.
    for (let i = 0; i < mergedHistory.length; i++) {
      if (mergedHistory[i].userInputMessage?.userInputMessageContext?.toolResults) {
        demoteUnpairedToolResults(mergedHistory[i].userInputMessage, mergedHistory[i - 1]);
      }
    }
    if (currentMessage?.userInputMessage?.userInputMessageContext?.toolResults) {
      demoteUnpairedToolResults(
        currentMessage.userInputMessage,
        mergedHistory[mergedHistory.length - 1]
      );
    }

    // A tool use that no result answers anywhere (a client that lost one of
    // two parallel results, or a conversation that ends on the tool call) gets the same 400
    // "Expected toolResult blocks". Such a tool use is dropped; its assistant text stays.
    const answeredToolUseIds = new Set<string>();
    for (const item of [...mergedHistory, currentMessage]) {
      const results = item?.userInputMessage?.userInputMessageContext?.toolResults;
      if (!Array.isArray(results)) continue;
      for (const result of results) {
        if (result?.toolUseId) answeredToolUseIds.add(result.toolUseId);
      }
    }
    for (const item of mergedHistory) {
      const toolUses = item.assistantResponseMessage?.toolUses;
      if (!Array.isArray(toolUses)) continue;
      const answered = toolUses.filter(
        (use) => use?.toolUseId && answeredToolUseIds.has(use.toolUseId)
      );
      if (answered.length === toolUses.length) continue;
      if (answered.length > 0) item.assistantResponseMessage.toolUses = answered;
      else {
        delete item.assistantResponseMessage.toolUses;
        // A turn with no tool use left needs text (an empty tool-turn text was only for a turn
        // that carries tool uses).
        if (!item.assistantResponseMessage.content) {
          item.assistantResponseMessage.content = KIRO_EMPTY_PLACEHOLDER;
        }
      }
    }

    // Ensure alternating roles by inserting synthetic assistant messages
    // between consecutive user turns that couldn't be merged.
    const alternatingHistory: KiroHistoryItem[] = [];
    for (const item of mergedHistory) {
      const last = alternatingHistory[alternatingHistory.length - 1];
      if (item.userInputMessage && last?.userInputMessage) {
        const syntheticAssistantTurn = {
          assistantResponseMessage: { content: "(empty)" },
        };
        Object.defineProperty(syntheticAssistantTurn, "__synthetic", {
          value: true,
          enumerable: false,
          configurable: true,
        });
        alternatingHistory.push(syntheticAssistantTurn);
      }
      alternatingHistory.push(item);
    }

    // The split system turn and its "(empty)" answer are not the conversation's first message:
    // the conversationId is still derived from the real question, as before.
    if (systemTurnSplit > 0) {
      for (const item of alternatingHistory.slice(0, 2)) {
        Object.defineProperty(item, "__synthetic", {
          value: true,
          enumerable: false,
          configurable: true,
        });
      }
    }

    return { history: alternatingHistory, currentMessage, toolsAttached: this.toolsAttached };
  }
}
