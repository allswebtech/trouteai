import type { ContextTokenCounts } from "../../config/contextTokenCategories.ts";
import { estimateTokens } from "../../services/contextManager.ts";
import { CLAUDE_OAUTH_TOOL_PREFIX } from "../../translator/request/openai-to-claude.ts";
import { getToolSource } from "../../utils/toolSources.ts";

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function isDeferred(tool: unknown): boolean {
  const record = asRecord(tool);
  return record?.defer_loading === true || asRecord(record?.function)?.defer_loading === true;
}

function resolveToolName(record?: JsonRecord, toolNameMap?: Map<string, string>): string {
  const rawName = record?.name ?? asRecord(record?.function)?.name;
  if (typeof rawName !== "string") return "";
  const name = toolNameMap?.get(rawName) ?? rawName;
  return name.startsWith(CLAUDE_OAUTH_TOOL_PREFIX)
    ? name.slice(CLAUDE_OAUTH_TOOL_PREFIX.length)
    : name;
}

function classifyTool(tool: unknown, toolNameMap?: Map<string, string>): keyof ContextTokenCounts {
  if (isDeferred(tool)) return "deferred";
  const record = asRecord(tool);
  const name = resolveToolName(record, toolNameMap);
  if (record?.type === "mcp" || getToolSource(name).startsWith("mcp")) return "mcp";
  return "tools";
}

function measureTool(
  counts: ContextTokenCounts,
  tool: unknown,
  toolNameMap?: Map<string, string>
): void {
  const record = asRecord(tool);
  const declarations = record?.functionDeclarations ?? record?.function_declarations;
  if (Array.isArray(declarations)) {
    for (const declaration of declarations) {
      counts[classifyTool(declaration, toolNameMap)] += estimateTokens(declaration);
    }
    return;
  }
  if (record?.type === "namespace" && Array.isArray(record.tools) && !isDeferred(tool)) {
    const deferred = record.tools.filter(isDeferred);
    if (deferred.length > 0 && deferred.length < record.tools.length) {
      counts.deferred += estimateTokens(deferred);
      tool = { ...record, tools: record.tools.filter((child) => !isDeferred(child)) };
    } else if (deferred.length > 0) {
      counts.deferred += estimateTokens(record);
      return;
    }
  }
  counts[classifyTool(tool, toolNameMap)] += estimateTokens(tool);
}

function readPromptCarriers(body: JsonRecord) {
  const nested = asRecord(body.request);
  return {
    input: body.messages ?? body.input ?? body.contents ?? nested?.contents,
    tools: body.tools ?? nested?.tools,
    system:
      body.system ??
      body.systemInstruction ??
      body.system_instruction ??
      nested?.systemInstruction ??
      nested?.system_instruction,
  };
}

function measureTools(counts: ContextTokenCounts, tools: unknown, body: JsonRecord) {
  if (!Array.isArray(tools)) return;
  const map = body._toolNameMap instanceof Map ? body._toolNameMap : undefined;
  for (const tool of tools) measureTool(counts, tool, map);
}

/** Count disjoint categories on the same upstream request snapshot, after translation. */
export function measureContextTokenCounts(
  providerRequest: unknown
): ContextTokenCounts | undefined {
  const body = asRecord(providerRequest);
  if (!body) return;
  const { input, tools, system } = readPromptCarriers(body);
  if (input == null && tools == null && system == null && body.instructions == null) return;

  const counts = { messages: 0, context: 0, tools: 0, mcp: 0, skills: 0, memory: 0, deferred: 0 };
  const measurePart = (category: "messages" | "context", part: unknown) => {
    counts[category] += estimateTokens(part);
  };

  measurePart("context", system);
  measurePart("context", body.instructions);
  for (const item of Array.isArray(input) ? input : [input]) {
    const role = asRecord(item)?.role;
    measurePart(role === "system" || role === "developer" ? "context" : "messages", item);
  }
  measureTools(counts, tools, body);
  return counts;
}
