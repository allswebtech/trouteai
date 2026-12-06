import { preserveSpans, restorePreservedBlocks, type PreservedBlock } from "../preservation.ts";
import { detectRiskSpans, type RiskGateConfig } from "./riskGate.ts";
import type { RiskCategory } from "./riskPatterns.ts";

export interface RiskGateStats {
  spansProtected: number;
  categories: Partial<Record<RiskCategory, number>>;
}

export interface RiskMaskResult {
  maskedBody: Record<string, unknown>;
  blocks: PreservedBlock[];
  stats: RiskGateStats;
}

interface TextPart {
  type?: string;
  text?: string;
}

/** Mask one content string; returns masked text + blocks + per-category counts. */
function maskString(
  text: string,
  cfg: RiskGateConfig,
  tally: Partial<Record<RiskCategory, number>>
): { masked: string; blocks: PreservedBlock[] } {
  const spans = detectRiskSpans(text, cfg);
  if (!spans.length) return { masked: text, blocks: [] };
  for (const s of spans) tally[s.category] = (tally[s.category] ?? 0) + 1;
  const { text: masked, blocks } = preserveSpans(
    text,
    spans.map((s) => ({ start: s.start, end: s.end, kind: `risk_${s.category}` }))
  );
  return { masked, blocks };
}

/** Mask the text inside a Claude `tool_result` block (string content or text parts). */
function maskToolResult(
  part: TextPart & { content?: unknown },
  cfg: RiskGateConfig,
  tally: Partial<Record<RiskCategory, number>>,
  allBlocks: PreservedBlock[]
): TextPart {
  const content = part.content;
  if (typeof content === "string") {
    const { masked, blocks } = maskString(content, cfg, tally);
    if (!blocks.length) return part;
    allBlocks.push(...blocks);
    return { ...part, content: masked } as TextPart;
  }
  if (!Array.isArray(content)) return part;
  let changed = false;
  const inner = (content as TextPart[]).map((q) => {
    if (q && q.type === "text" && typeof q.text === "string") {
      const { masked, blocks } = maskString(q.text, cfg, tally);
      if (!blocks.length) return q;
      changed = true;
      allBlocks.push(...blocks);
      return { ...q, text: masked };
    }
    return q;
  });
  return changed ? ({ ...part, content: inner } as TextPart) : part;
}

// OpenAI Responses bodies (Codex) hold their turns in `input`. These are the text fields the
// body adapter hands to the engines: a message's content and a tool call's output.
const RESPONSES_TEXT_PARTS = new Set(["text", "input_text", "output_text"]);
const RESPONSES_TOOL_OUTPUTS = new Set([
  "function_call_output",
  "local_shell_call_output",
  "apply_patch_call_output",
]);

/** The field of a Responses item whose text the engines compress, or null. */
export function responsesTextField(item: Record<string, unknown>): "content" | "output" | null {
  const type = typeof item.type === "string" ? item.type : "message";
  if (type === "message") return "content";
  if (!RESPONSES_TOOL_OUTPUTS.has(type)) return null;
  return item.output !== null && item.output !== undefined ? "output" : "content";
}

/** The text parts of a Responses content value (string or parts). */
export function isResponsesTextPart(part: unknown): part is { type: string; text: string } {
  const p = part as { type?: unknown; text?: unknown } | null;
  return !!p && RESPONSES_TEXT_PARTS.has(p.type as string) && typeof p.text === "string";
}

function maskResponsesContent(
  content: unknown,
  cfg: RiskGateConfig,
  tally: Partial<Record<RiskCategory, number>>,
  allBlocks: PreservedBlock[]
): unknown {
  if (typeof content === "string") {
    const { masked, blocks } = maskString(content, cfg, tally);
    if (!blocks.length) return content;
    allBlocks.push(...blocks);
    return masked;
  }
  if (!Array.isArray(content)) return content;
  let changed = false;
  const parts = content.map((p) => {
    if (!isResponsesTextPart(p)) return p;
    const { masked, blocks } = maskString(p.text, cfg, tally);
    if (!blocks.length) return p;
    changed = true;
    allBlocks.push(...blocks);
    return { ...p, text: masked };
  });
  return changed ? parts : content;
}

function maskResponsesInput(
  input: unknown,
  cfg: RiskGateConfig,
  tally: Partial<Record<RiskCategory, number>>,
  allBlocks: PreservedBlock[]
): unknown {
  if (!Array.isArray(input)) return maskResponsesContent(input, cfg, tally, allBlocks);
  let changed = false;
  const items = input.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const it = item as Record<string, unknown>;
    const field = responsesTextField(it);
    if (!field) return item;
    const next = maskResponsesContent(it[field], cfg, tally, allBlocks);
    if (next === it[field]) return item;
    changed = true;
    return { ...it, [field]: next };
  });
  return changed ? items : input;
}

function restoreResponsesContent(content: unknown, blocks: PreservedBlock[]): unknown {
  if (typeof content === "string") return restorePreservedBlocks(content, blocks);
  if (!Array.isArray(content)) return content;
  return content.map((p) =>
    isResponsesTextPart(p) ? { ...p, text: restorePreservedBlocks(p.text, blocks) } : p
  );
}

/** A Responses body the adapter reads through `input` (no messages, no Kiro envelope). */
export function isResponsesInputBody(body: Record<string, unknown>): boolean {
  const state = body.conversationState;
  const kiro = !!state && typeof state === "object" && !Array.isArray(state);
  return (
    !Array.isArray(body.messages) &&
    !kiro &&
    (typeof body.input === "string" || Array.isArray(body.input))
  );
}

/**
 * Mask risky spans in every message content (string, `{type:"text"}` parts, and the text
 * inside Claude `tool_result` blocks).
 * Pure: clones touched messages, leaves the original body unmutated. Fail-open.
 */
export function applyRiskMask(body: Record<string, unknown>, cfg: RiskGateConfig): RiskMaskResult {
  const tally: Partial<Record<RiskCategory, number>> = {};
  const allBlocks: PreservedBlock[] = [];
  const messages = body.messages;
  if (isResponsesInputBody(body)) {
    const input = maskResponsesInput(body.input, cfg, tally, allBlocks);
    return {
      maskedBody: input === body.input ? body : { ...body, input },
      blocks: allBlocks,
      stats: { spansProtected: allBlocks.length, categories: tally },
    };
  }
  if (!Array.isArray(messages)) {
    return { maskedBody: body, blocks: [], stats: { spansProtected: 0, categories: {} } };
  }

  let changed = false;
  const maskedMessages = messages.map((msg) => {
    const m = msg as { role?: unknown; content?: unknown };
    if (typeof m.content === "string") {
      const { masked, blocks } = maskString(m.content, cfg, tally);
      if (!blocks.length) return msg;
      changed = true;
      allBlocks.push(...blocks);
      return { ...m, content: masked };
    }
    if (Array.isArray(m.content)) {
      let partChanged = false;
      const parts = (m.content as TextPart[]).map((p) => {
        if (p && p.type === "text" && typeof p.text === "string") {
          const { masked, blocks } = maskString(p.text, cfg, tally);
          if (!blocks.length) return p;
          partChanged = true;
          allBlocks.push(...blocks);
          return { ...p, text: masked };
        }
        if (p && p.type === "tool_result") {
          const next = maskToolResult(p, cfg, tally, allBlocks);
          if (next !== p) partChanged = true;
          return next;
        }
        return p;
      });
      if (!partChanged) return msg;
      changed = true;
      return { ...m, content: parts };
    }
    return msg;
  });

  const maskedBody = changed ? { ...body, messages: maskedMessages } : body;
  return {
    maskedBody,
    blocks: allBlocks,
    stats: { spansProtected: allBlocks.length, categories: tally },
  };
}

/** Restore every masked span in the (possibly compressed) body. Fail-open. */
export function restoreRiskBlocks(
  body: Record<string, unknown>,
  blocks: PreservedBlock[]
): Record<string, unknown> {
  if (!blocks.length) return body;
  const messages = body.messages;
  if (isResponsesInputBody(body)) {
    if (!Array.isArray(body.input)) {
      return { ...body, input: restoreResponsesContent(body.input, blocks) };
    }
    return {
      ...body,
      input: body.input.map((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return item;
        const it = item as Record<string, unknown>;
        const field = responsesTextField(it);
        return field ? { ...it, [field]: restoreResponsesContent(it[field], blocks) } : item;
      }),
    };
  }
  if (!Array.isArray(messages)) return body;
  const restoreParts = (content: unknown): unknown => {
    if (typeof content === "string") return restorePreservedBlocks(content, blocks);
    if (Array.isArray(content)) {
      return (content as Array<TextPart & { content?: unknown }>).map((p) => {
        if (p && p.type === "text" && typeof p.text === "string") {
          return { ...p, text: restorePreservedBlocks(p.text, blocks) };
        }
        if (
          p &&
          p.type === "tool_result" &&
          (typeof p.content === "string" || Array.isArray(p.content))
        ) {
          return { ...p, content: restoreParts(p.content) };
        }
        return p;
      });
    }
    return content;
  };
  return {
    ...body,
    messages: messages.map((msg) => {
      const m = msg as { content?: unknown };
      if (typeof m.content === "string" || Array.isArray(m.content)) {
        return { ...m, content: restoreParts(m.content) };
      }
      return msg;
    }),
  };
}
