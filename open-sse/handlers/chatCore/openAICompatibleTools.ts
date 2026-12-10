import { FORMATS } from "../../translator/formats.ts";
import {
  IMAGE_GENERATION_TOOL_TYPES,
  TOOL_SEARCH_TOOL_TYPES,
} from "../../translator/request/openai-responses/helpers.ts";

type Tool = Record<string, unknown>;

// Tool types the Responses translator turns into Chat function tools (or drops) by its own rule.
// It refuses every other type with an error, and passes web_search through with its own type,
// which a provider that takes only function tools rejects: those are handled below as for any
// other format. Keep in step with the tool handling in openai-responses.ts.
const RESPONSES_TRANSLATOR_TOOL_TYPES = new Set([
  "function",
  "custom",
  "command",
  "namespace",
  "local_shell",
]);

function responsesTranslatorTakes(tool: Tool): boolean {
  const type = typeof tool.type === "string" ? tool.type : "";
  return (
    !type ||
    RESPONSES_TRANSLATOR_TOOL_TYPES.has(type) ||
    TOOL_SEARCH_TOOL_TYPES.test(type) ||
    IMAGE_GENERATION_TOOL_TYPES.test(type) ||
    !!tool.function
  );
}

/**
 * Tools for a custom OpenAI-compatible provider: tools without a name and without `.function`
 * are dropped (they cannot be converted), named non-function tools become function tools so the
 * translator does not throw on the unknown type.
 *
 * A Responses request keeps the tools its translator converts by its own rule (custom,
 * namespace, tool_search, local_shell, image generation): a custom tool gets its
 * { input: string } schema there and a namespace its children, which turning them into plain
 * functions here would lose. Its other hosted tools (web_search, file_search, code_interpreter,
 * mcp, computer_use_preview, ...) are still dropped when nameless or turned into functions when
 * named, as for other formats: the translator would refuse the request on most of them and send
 * web_search on as a non-function tool.
 */
export function normalizeOpenAICompatibleTools(
  tools: Tool[],
  sourceFormat: string
): { tools: Tool[]; dropped: number } {
  const isResponses = sourceFormat === FORMATS.OPENAI_RESPONSES;
  const keep = (tool: Tool) =>
    isResponses ? responsesTranslatorTakes(tool) : !tool.type || tool.type === "function";

  // A non-object entry cannot be converted: dropped like a nameless tool.
  const isTool = (tool: unknown): tool is Tool => !!tool && typeof tool === "object";
  // Nothing to change (the usual case): the same array, no copy.
  if (tools.every((tool) => isTool(tool) && (keep(tool) || !!tool.function))) {
    return { tools, dropped: 0 };
  }

  const before = tools.length;
  const normalized = tools
    .filter((tool) => isTool(tool) && (keep(tool) || !!tool.function || !!tool.name))
    .map((tool) => {
      if (keep(tool) || tool.function) return tool;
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
