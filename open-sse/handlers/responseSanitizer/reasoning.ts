export const REASONING_TAG_NAMES = ["think", "thinking", "thought", "internal_thought"];
export const REASONING_TAG_PATTERN = REASONING_TAG_NAMES.join("|");
// Matches complete <think>/<thinking>/<thought>/<internal_thought> blocks.
export const THINK_TAG_REGEX = new RegExp(
  `<(${REASONING_TAG_PATTERN})\\b[^>]*>([\\s\\S]*?)<\\/\\1>`,
  "gi"
);
export const REASONING_CLOSE_TAG_REGEX = new RegExp(`</(${REASONING_TAG_PATTERN})>`, "i");
export const REASONING_TAG_FRAGMENT_REGEX = new RegExp(
  `</?(${REASONING_TAG_PATTERN})\\b[^>]*>`,
  "gi"
);
export const CONTENT_OPEN_TAG_REGEX = /<content\b[^>]*>/i;
// Matches an unclosed reasoning tag at the end of a message. Some providers can
// emit malformed/open reasoning wrappers (for example "<thought\n...") before a
// tool call. Treat that tail as reasoning instead of visible assistant text.
export const UNCLOSED_REASONING_TAG_REGEX = new RegExp(
  `<(${REASONING_TAG_PATTERN})(?:\\s[^>]*)?(?:>|\\r?\\n)([\\s\\S]*)$`,
  "i"
);

// Collapse runs of 2+ consecutive newlines into \n\n
// Tool call responses from thinking models often accumulate excessive newlines
export const EXCESSIVE_NEWLINES = /\n{2,}/g;
export function collapseExcessiveNewlines(text: string): string {
  return text.replace(EXCESSIVE_NEWLINES, "\n\n");
}

// The functions below give what the expressions above give, in one pass: the expressions tried
// every "<" again and scanned to the end of the text for a ">" or a closing tag, so an answer of
// many open tags without one held the process for seconds.
const WORD_CHAR = /[A-Za-z0-9_]/;
const SPACE_CHAR = /\s/;

// The expressions match the tag names in ASCII case only ("i" without "u").
function asciiLower(text: string): string {
  return text.replace(/[A-Z]+/g, (run) => run.toLowerCase());
}

// The next index of `needle` at or after `from`, for callers whose `from` only moves forward.
function forwardFinder(haystack: string, needle: string): (from: number) => number {
  let found = -2;
  return (from) => {
    if (found !== -1 && found < from) found = haystack.indexOf(needle, from);
    return found;
  };
}

// The reasoning tag name at `at`, followed by a word boundary (`(name)\b`).
function reasoningTagNameAt(lower: string, at: number): string | null {
  for (const name of REASONING_TAG_NAMES) {
    if (!lower.startsWith(name, at)) continue;
    const next = at + name.length;
    if (next >= lower.length || !WORD_CHAR.test(lower[next])) return name;
  }
  return null;
}

// THINK_TAG_REGEX: removes complete blocks and collects their trimmed, non-empty inner text.
function removeCompleteReasoningBlocks(text: string, parts: string[]): string | null {
  const lower = asciiLower(text);
  const nextGt = forwardFinder(lower, ">");
  const closers = new Map<string, (from: number) => number>();
  let out = "";
  let copied = 0;
  let found = false;
  for (let p = lower.indexOf("<"); p !== -1; p = lower.indexOf("<", p + 1)) {
    const name = reasoningTagNameAt(lower, p + 1);
    if (!name) continue;
    const openEnd = nextGt(p + 1 + name.length);
    if (openEnd === -1) continue;
    let findClose = closers.get(name);
    if (!findClose) {
      findClose = forwardFinder(lower, `</${name}>`);
      closers.set(name, findClose);
    }
    const close = findClose(openEnd + 1);
    if (close === -1) continue;
    found = true;
    const inner = text.slice(openEnd + 1, close).trim();
    if (inner) parts.push(inner);
    out += text.slice(copied, p);
    copied = close + name.length + 3;
    p = copied - 1;
  }
  return found ? out + text.slice(copied) : null;
}

// CONTENT_OPEN_TAG_REGEX: the index of the first `<content\b[^>]*>`, or -1.
function findContentOpenTag(text: string): number {
  const lower = asciiLower(text);
  for (let p = lower.indexOf("<content"); p !== -1; p = lower.indexOf("<content", p + 1)) {
    const after = p + "<content".length;
    if (after < lower.length && WORD_CHAR.test(lower[after])) continue;
    return lower.indexOf(">", after) === -1 ? -1 : p;
  }
  return -1;
}

// UNCLOSED_REASONING_TAG_REGEX: the index of the first match and its second group.
function matchUnclosedReasoningTag(text: string): { index: number; reasoning: string } | null {
  const lower = asciiLower(text);
  const nextGt = forwardFinder(lower, ">");
  const lastBreak = lower.lastIndexOf("\n");
  for (let p = lower.indexOf("<"); p !== -1; p = lower.indexOf("<", p + 1)) {
    const name = reasoningTagNameAt(lower, p + 1);
    if (!name) continue;
    const e = p + 1 + name.length;
    if (e >= text.length) continue;
    // `(?:\s[^>]*)?` first: up to the first ">" or, with none left, back to the last line break.
    if (SPACE_CHAR.test(text[e])) {
      const gt = nextGt(e + 1);
      if (gt !== -1) return { index: p, reasoning: text.slice(gt + 1) };
      if (lastBreak > e) return { index: p, reasoning: text.slice(lastBreak + 1) };
    }
    if (text[e] === ">" || text[e] === "\n") return { index: p, reasoning: text.slice(e + 1) };
    if (text[e] === "\r" && text[e + 1] === "\n") return { index: p, reasoning: text.slice(e + 2) };
  }
  return null;
}

export function cleanReasoningFragment(text: string): string {
  // REASONING_TAG_FRAGMENT_REGEX removed in one pass.
  const lower = asciiLower(text);
  const nextGt = forwardFinder(lower, ">");
  let out = "";
  let copied = 0;
  for (let p = lower.indexOf("<"); p !== -1; p = lower.indexOf("<", p + 1)) {
    const nameAt = lower[p + 1] === "/" ? p + 2 : p + 1;
    const name = reasoningTagNameAt(lower, nameAt);
    if (!name) continue;
    const end = nextGt(nameAt + name.length);
    if (end === -1) continue;
    out += text.slice(copied, p);
    copied = end + 1;
    p = end;
  }
  return (out + text.slice(copied)).trim();
}

export function splitClosingOnlyReasoningPrefix(text: string): {
  content: string;
  thinking: string | null;
} | null {
  const closeMatch = text.match(REASONING_CLOSE_TAG_REGEX);
  if (!closeMatch || closeMatch.index === undefined || closeMatch.index === 0) return null;
  const closeIndex = closeMatch.index;

  const suffix = text.slice(closeIndex + closeMatch[0].length);
  if (findContentOpenTag(suffix) === -1) return null;

  const thinking = cleanReasoningFragment(text.slice(0, closeIndex));
  if (!thinking) return null;
  return { content: suffix.trim(), thinking };
}

export function movePrefixBeforeContentTagToThinking(
  cleaned: string,
  thinkingParts: string[]
): string {
  const contentIndex = findContentOpenTag(cleaned);
  if (contentIndex <= 0) return cleaned;

  const prefix = cleanReasoningFragment(cleaned.slice(0, contentIndex));
  if (prefix) thinkingParts.unshift(prefix);
  return cleaned.slice(contentIndex);
}

/**
 * Extract <think> blocks from text content and return separated parts.
 * @returns {{ content: string, thinking: string | null }}
 */
export function extractThinkingFromContent(text: string): {
  content: string;
  thinking: string | null;
} {
  if (!text || typeof text !== "string") {
    return { content: text || "", thinking: null };
  }

  const thinkingParts: string[] = [];
  let hasThinkTags = false;

  const withoutBlocks = removeCompleteReasoningBlocks(text, thinkingParts);
  if (withoutBlocks !== null) hasThinkTags = true;
  let cleaned = withoutBlocks ?? text;

  if (!hasThinkTags) {
    const closingOnly = splitClosingOnlyReasoningPrefix(cleaned);
    if (closingOnly) {
      return closingOnly;
    }
  }

  const unclosedMatch = matchUnclosedReasoningTag(cleaned);
  if (unclosedMatch) {
    hasThinkTags = true;
    const reasoning = unclosedMatch.reasoning.trim();
    if (reasoning) thinkingParts.push(reasoning);
    const prefix = cleaned.slice(0, unclosedMatch.index);
    cleaned = /^(?:\s|§\d+§)*$/.test(prefix) ? "" : prefix;
  }

  if (!hasThinkTags) {
    return { content: text, thinking: null };
  }

  cleaned = movePrefixBeforeContentTagToThinking(cleaned, thinkingParts);

  return {
    content: cleaned.trim(),
    thinking: thinkingParts.length > 0 ? thinkingParts.join("\n\n") : null,
  };
}

export function normalizeReasoningRouteId(value: unknown): string {
  return typeof value === "string" ? value.toLowerCase() : "";
}

export function isAntigravityReasoningRoute(providerId: string, modelId: string): boolean {
  return (
    providerId.includes("antigravity") ||
    providerId === "agy" ||
    modelId.includes("antigravity/") ||
    modelId.startsWith("agy/")
  );
}

export function isTextualReasoningTagNativeRoute(providerId: string, modelId: string): boolean {
  const routeId = `${providerId}/${modelId}`;
  return (
    /deepseek[-_/]?r1\b/.test(routeId) ||
    /r1[-_/]?distill\b/.test(routeId) ||
    /(?:^|[/:_-])qwq(?:[/._:-]|$)/.test(routeId) ||
    /(?:^|[/_-])k3(?:[/._:-]|$)/.test(modelId) ||
    // MiniMax M3 leaks raw <think>...</think> into `content` on its OpenAI-format
    // provider tiers (trae, huggingchat, bazaarlink, ollama-cloud, opencode, cline,
    // opencode-zen, codebuddy-cn) and on its direct Anthropic Messages tiers
    // (minimax, minimax-cn) too. Only non-M3 minimax models surface reasoning
    // natively as a structured thinking block.
    ((providerId === "minimax" || providerId === "minimax-cn") &&
      /minimax[-_]?m3\b/.test(modelId)) ||
    (providerId !== "minimax" && providerId !== "minimax-cn" && /minimax[-_]?m3\b/.test(routeId))
  );
}

export function shouldParseTextualReasoningTags(provider?: unknown, model?: unknown): boolean {
  const providerId = normalizeReasoningRouteId(provider);
  const modelId = normalizeReasoningRouteId(model);
  return (
    !isAntigravityReasoningRoute(providerId, modelId) &&
    isTextualReasoningTagNativeRoute(providerId, modelId)
  );
}
