/**
 * The tool name a Claude-format client gets for a tool call an upstream made.
 *
 * Upstreams and models give a tool's name back in another case ("bash" for the declared
 * "Bash", "croncreate" for "CronCreate"), and Claude Code refuses a name it did not declare
 * ("No such tool available"). The request's own tool list decides the spelling: a client that
 * declared "Bash" gets "Bash", a client that declared "bash" (OpenCode and other
 * Anthropic-format clients) gets "bash". Order:
 *   1. a rename the gateway made itself (`toolNameMap`, sent name -> client name), when it is
 *      not an identity entry;
 *   2. the declared spelling, exact, then ignoring case;
 *   3. a rename in `toolNameMap` ignoring case;
 *   4. for a name the request did not declare, the Claude Code spelling of a known tool
 *      ("bash" -> "Bash"); anything else stays as it came.
 */
import { TOOL_RENAME_MAP } from "../../services/claudeCodeToolRemapper.ts";

/** Declared tool names: exact spellings, and the first spelling per lowercase form. */
export type DeclaredToolNames = { exact: Set<string>; byLower: Map<string, string> };

const declaredCache = new WeakMap<object, DeclaredToolNames>();

/**
 * The declared names of a request's tools, from a name-keyed Map (the tool schema map the
 * stream state carries) or a tools array (OpenAI `function.name` or Claude `name`). Cached per
 * object, so a stream builds it once. Null when nothing is declared.
 */
export function declaredToolNames(source: unknown): DeclaredToolNames | null {
  if (!source || typeof source !== "object") return null;
  const cached = declaredCache.get(source);
  if (cached) return cached;
  const names: string[] = [];
  if (source instanceof Map) {
    for (const key of source.keys()) if (typeof key === "string" && key) names.push(key);
  } else if (Array.isArray(source)) {
    for (const tool of source) {
      if (!tool || typeof tool !== "object") continue;
      const fn = (tool as { function?: { name?: unknown } }).function;
      const name = typeof fn?.name === "string" ? fn.name : (tool as { name?: unknown }).name;
      if (typeof name === "string" && name.trim()) names.push(name.trim());
    }
  }
  if (names.length === 0) return null;
  const declared: DeclaredToolNames = { exact: new Set(names), byLower: new Map() };
  for (const name of names) {
    const lower = name.toLowerCase();
    if (!declared.byLower.has(lower)) declared.byLower.set(lower, name);
  }
  declaredCache.set(source, declared);
  return declared;
}

function mappedName(map: Map<string, string> | null | undefined, name: string): string | null {
  if (!(map instanceof Map) || map.size === 0) return null;
  const exact = map.get(name);
  return typeof exact === "string" && exact !== name ? exact : null;
}

/** See the file comment. `declared` comes from declaredToolNames(). */
export function restoreClaudeToolName(
  rawName: string,
  declared: DeclaredToolNames | null | undefined,
  toolNameMap?: Map<string, string> | null
): string {
  if (typeof rawName !== "string" || !rawName) return rawName;

  const aliased = mappedName(toolNameMap, rawName);
  if (aliased !== null) return aliased;

  if (declared) {
    if (declared.exact.has(rawName)) return rawName;
    const spelled = declared.byLower.get(rawName.toLowerCase());
    if (spelled !== undefined) return mappedName(toolNameMap, spelled) ?? spelled;
  }

  if (toolNameMap instanceof Map && toolNameMap.size > 0) {
    const lower = rawName.toLowerCase();
    for (const [sent, original] of toolNameMap) {
      if (typeof original !== "string" || original === rawName) continue;
      if (sent.toLowerCase() === lower || original.toLowerCase() === lower) return original;
    }
  }

  const canonical = Object.hasOwn(TOOL_RENAME_MAP, rawName.toLowerCase())
    ? TOOL_RENAME_MAP[rawName.toLowerCase()]
    : undefined;
  return canonical ?? rawName;
}
