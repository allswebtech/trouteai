import { FORMATS } from "../../translator/formats.ts";
import { sanitizeOpenAITool } from "../../services/toolSchemaSanitizer.ts";

export function sanitizeChatRequestBody(
  body: Record<string, unknown>,
  sourceFormat: string,
  targetFormat: string
): Record<string, unknown> {
  // The outbound protocol decides the token field. A Responses client routed to a Chat, Claude,
  // Gemini or Kiro target gets `max_tokens`, which those translators read; `max_output_tokens`
  // would be carried along unread and the client's limit lost.
  const prefersResponsesTokenField = targetFormat === FORMATS.OPENAI_RESPONSES;
  // A Claude-format body is translated through claude-to-openai first, and that translator reads
  // `max_tokens` — the field Claude clients send. Renaming it to max_output_tokens here (a
  // Responses target) would drop the output cap before the translator sees it, so the upstream
  // request would ship with no output limit. Leave Claude token fields alone; the Responses
  // request normaliser renames them later on the translated body.
  const skipResponsesTokenRename = sourceFormat === FORMATS.CLAUDE;

  if (prefersResponsesTokenField && !skipResponsesTokenRename) {
    if (body.max_output_tokens === undefined) {
      if (body.max_completion_tokens !== undefined) {
        body.max_output_tokens = body.max_completion_tokens;
        delete body.max_completion_tokens;
      } else if (body.max_tokens !== undefined) {
        body.max_output_tokens = body.max_tokens;
        delete body.max_tokens;
      }
    }
  } else if (body.max_output_tokens !== undefined) {
    if (body.max_tokens === undefined) {
      body.max_tokens = body.max_output_tokens;
    }
    delete body.max_output_tokens;
  }

  if (Array.isArray(body.messages)) {
    body.messages = body.messages.map((msg: Record<string, unknown>) => {
      if (msg.name === "") {
        const { name: _n, ...rest } = msg;
        return rest;
      }
      return msg;
    });
  }
  if (Array.isArray(body.input)) {
    body.input = body.input.map((item: Record<string, unknown>) => {
      if (item.name === "") {
        const { name: _n, ...rest } = item;
        return rest;
      }
      return item;
    });
  }

  if (Array.isArray(body.tools)) {
    body.tools = body.tools.filter((tool: Record<string, unknown>) => {
      const toolType = typeof tool.type === "string" ? tool.type : "";
      if (toolType && toolType !== "function" && !tool.function && tool.name === undefined) {
        return true;
      }
      const fn = tool.function as Record<string, unknown> | undefined;
      const name = fn?.name ?? tool.name;
      return name && String(name).trim().length > 0;
    });

    body.tools = body.tools.map((tool) => sanitizeOpenAITool(tool) as (typeof body.tools)[number]);
  }

  return body;
}
