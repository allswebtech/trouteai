/**
 * Claude Code's inline-tools beta: deferred MCP tools arrive mid-session as content blocks
 * instead of entries in `tools[]`:
 *
 *   { type: "tool_addition", tool: { type: "tool_definition", definition: { name, ... } } }
 *   { type: "tool_addition", tool: { type: "tool_reference", name } }
 *
 * Only Anthropic's own Messages API reads those blocks. Other Claude-format servers refuse them
 * with a 400, and the translators to other formats have no form for them, so the model never saw
 * the tool. For those targets the definitions move into `tools[]` (once per name) and the blocks
 * are removed.
 */

type JsonRecord = Record<string, unknown>;

const TOOL_ADDITION = "tool_addition";

/**
 * Providers whose upstream is Anthropic's Messages API and that forward the client's
 * `anthropic-beta` (the inline-tools beta included), so the blocks reach them as they are.
 */
export function acceptsInlineToolAdditions(provider: string | null | undefined): boolean {
  if (typeof provider !== "string") return false;
  return (
    provider === "claude" ||
    provider === "anthropic" ||
    provider.startsWith("anthropic-compatible-")
  );
}

function isToolAddition(block: unknown): block is JsonRecord {
  return !!block && typeof block === "object" && (block as JsonRecord).type === TOOL_ADDITION;
}

function definitionOf(block: JsonRecord): JsonRecord | null {
  const tool = block.tool as JsonRecord | undefined;
  const definition = tool && typeof tool === "object" ? (tool.definition as unknown) : undefined;
  if (!definition || typeof definition !== "object" || Array.isArray(definition)) return null;
  const name = (definition as JsonRecord).name;
  return typeof name === "string" && name ? (definition as JsonRecord) : null;
}

function toContentArray(content: unknown): unknown[] {
  if (Array.isArray(content)) return content;
  if (typeof content === "string" && content) return [{ type: "text", text: content }];
  return [];
}

/** Whether any message (or the system array) holds a tool_addition block; no copies made. */
function hasToolAdditions(body: JsonRecord): boolean {
  if (Array.isArray(body.system) && body.system.some(isToolAddition)) return true;
  for (const msg of body.messages as unknown[]) {
    const content = (msg as JsonRecord | null)?.content;
    if (Array.isArray(content) && content.some(isToolAddition)) return true;
  }
  return false;
}

/**
 * Move every tool_addition definition into `tools[]` and drop the blocks. A turn left without
 * content is removed; when that puts two turns of the same role next to each other they are
 * merged, so strict upstreams keep the role alternation.
 *
 * Copy-on-write: the input body is never changed (a fallback to another account or combo step
 * translates the original body again). Returns the same object when there is no such block.
 */
export function hoistToolAdditions<T extends JsonRecord>(body: T): T {
  if (!body || typeof body !== "object" || !Array.isArray(body.messages)) return body;
  if (!hasToolAdditions(body)) return body;

  const sourceTools = Array.isArray(body.tools) ? (body.tools as JsonRecord[]) : null;
  const names = new Set<string>();
  for (const tool of sourceTools ?? []) {
    if (tool && typeof tool.name === "string") names.add(tool.name);
  }
  const added: JsonRecord[] = [];

  const collect = (blocks: unknown[]): unknown[] => {
    if (!blocks.some(isToolAddition)) return blocks;
    const kept: unknown[] = [];
    for (const block of blocks) {
      if (!isToolAddition(block)) {
        kept.push(block);
        continue;
      }
      const definition = definitionOf(block);
      if (definition && !names.has(definition.name as string)) {
        names.add(definition.name as string);
        added.push({ ...definition });
      }
    }
    return kept;
  };

  const system = Array.isArray(body.system) ? collect(body.system) : body.system;

  const messages: JsonRecord[] = [];
  let droppedSinceLastKept = false;
  for (const msg of body.messages as JsonRecord[]) {
    if (!msg || !Array.isArray(msg.content)) {
      messages.push(msg);
      droppedSinceLastKept = false;
      continue;
    }
    const content = collect(msg.content);
    if (content.length === 0 && msg.content.length > 0) {
      droppedSinceLastKept = true;
      continue;
    }
    const next = content === msg.content ? msg : { ...msg, content };
    const last = messages[messages.length - 1];
    if (droppedSinceLastKept && last && last.role === next.role) {
      messages[messages.length - 1] = {
        ...last,
        content: [...toContentArray(last.content), ...toContentArray(next.content)],
      };
    } else {
      messages.push(next);
    }
    droppedSinceLastKept = false;
  }

  return {
    ...body,
    messages,
    ...(Array.isArray(body.system) ? { system } : {}),
    ...(added.length > 0 ? { tools: [...(sourceTools ?? []), ...added] } : {}),
  };
}

/** Claude -> Claude: the blocks stay for Anthropic-native targets and are moved otherwise. */
export function hoistDeferredToolsForTarget<T extends JsonRecord>(
  body: T,
  provider: string | null | undefined
): T {
  return acceptsInlineToolAdditions(provider) ? body : hoistToolAdditions(body);
}
