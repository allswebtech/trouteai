import { CLAUDE_OAUTH_TOOL_PREFIX } from "../../translator/request/openai-to-claude.ts";

function declaredToolNames(tools: unknown[]): string[] {
  const names: string[] = [];
  for (const tool of tools) {
    const toolRecord = tool as Record<string, unknown>;
    const toolData =
      toolRecord?.type === "function" &&
      toolRecord.function &&
      typeof toolRecord.function === "object"
        ? (toolRecord.function as Record<string, unknown>)
        : toolRecord;
    const originalName = typeof toolData?.name === "string" ? toolData.name.trim() : "";
    if (originalName) names.push(originalName);
  }
  return names;
}

export function buildClaudePassthroughToolNameMap(
  body: Record<string, unknown> | null | undefined
) {
  if (!body || !Array.isArray(body.tools)) return null;

  const names = declaredToolNames(body.tools);
  const lowerNames = new Set(names.map((name) => name.toLowerCase()));
  const toolNameMap = new Map<string, string>();
  for (const name of names) {
    toolNameMap.set(`${CLAUDE_OAUTH_TOOL_PREFIX}${name}`, name);
    // The native executor strips a leading `proxy_`, so a tool the client named `proxy_x` comes
    // back as `x`. Map it home unless the client also declared `x` in any casing: the restorer
    // matches names case-insensitively, so an `x` alias would otherwise rename a declared `X`.
    const stripped = name.startsWith(CLAUDE_OAUTH_TOOL_PREFIX)
      ? name.slice(CLAUDE_OAUTH_TOOL_PREFIX.length)
      : "";
    if (stripped && !lowerNames.has(stripped.toLowerCase())) toolNameMap.set(stripped, name);
  }

  return toolNameMap.size > 0 ? toolNameMap : null;
}

export function restoreClaudePassthroughToolNames(
  responseBody: Record<string, unknown>,
  toolNameMap: Map<string, string> | null
) {
  if (!toolNameMap || !Array.isArray(responseBody?.content)) return responseBody;

  let changed = false;
  const content = responseBody.content.map((block: Record<string, unknown>) => {
    if (block?.type !== "tool_use" || typeof block?.name !== "string") return block;
    const restoredName = toolNameMap.get(block.name) ?? block.name;
    if (restoredName === block.name) return block;
    changed = true;
    return {
      ...block,
      name: restoredName,
    };
  });

  if (!changed) return responseBody;
  return {
    ...responseBody,
    content,
  };
}

export function mergeResponseToolNameMap(
  baseToolNameMap: Map<string, string> | null,
  transformedBody: Record<string, unknown> | null | undefined
) {
  const executorToolNameMap =
    transformedBody && transformedBody._toolNameMap instanceof Map
      ? (transformedBody._toolNameMap as Map<string, string>)
      : null;

  if (!executorToolNameMap?.size) return baseToolNameMap;
  if (!baseToolNameMap?.size) return executorToolNameMap;

  const merged = new Map(baseToolNameMap);
  for (const [toolName, originalName] of executorToolNameMap.entries()) {
    merged.set(toolName, originalName);
  }
  return merged;
}
