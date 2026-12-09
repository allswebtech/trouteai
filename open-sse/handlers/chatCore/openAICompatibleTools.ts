import { FORMATS } from "../../translator/formats.ts";

type Tool = Record<string, unknown>;

/**
 * Tools for a custom OpenAI-compatible provider: tools without a name and without `.function`
 * are dropped (they cannot be converted), named non-function tools become function tools so the
 * translator does not throw on the unknown type.
 *
 * A Responses request is left as it is: its translator has dedicated handling for custom,
 * namespace, tool_search, local_shell and hosted tools (a custom tool gets its
 * { input: string } schema, a namespace its children), and turning them into plain functions
 * here would lose that before the format-aware conversion runs.
 */
export function normalizeOpenAICompatibleTools(
  tools: Tool[],
  sourceFormat: string
): { tools: Tool[]; dropped: number } {
  if (sourceFormat === FORMATS.OPENAI_RESPONSES) return { tools, dropped: 0 };

  const before = tools.length;
  const normalized = tools
    .filter((tool) => !tool.type || tool.type === "function" || !!tool.function || !!tool.name)
    .map((tool) => {
      if (!tool.type || tool.type === "function" || tool.function) return tool;
      return {
        type: "function",
        function: {
          name: tool.name,
          ...(tool.description === undefined ? {} : { description: tool.description }),
          ...(tool.parameters !== undefined || tool.input_schema !== undefined
            ? { parameters: tool.parameters ?? tool.input_schema ?? {} }
            : {}),
          ...(tool.strict === undefined ? {} : { strict: tool.strict }),
        },
      };
    });
  return { tools: normalized, dropped: before - normalized.length };
}
