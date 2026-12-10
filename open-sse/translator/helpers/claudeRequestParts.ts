/**
 * How a Claude Messages request is read, shared by the translators that take one: Claude ->
 * OpenAI (claude-to-openai.ts) and Claude -> Kiro (claude-to-kiro.ts). Each turns the result into
 * its own target shape; the reading of Anthropic's blocks (documents, tool results with images,
 * earlier web search turns, thinking and its signature) exists once.
 */
import { webSearchBlockToText } from "../../services/webSearchResultText.ts";
import { MAX_PDF_PAGE_IMAGES, extractPdfPageImages, extractPdfText } from "../../utils/pdfText.ts";
import { ImageInputError } from "../../utils/imageInput.ts";

type JsonRecord = Record<string, unknown>;

/**
 * Anthropic injects a dynamic `x-anthropic-billing-header: <value>` line at
 * the top of some system prompts. When we translate Claude to another format
 * and forward to a non-Anthropic upstream, that line both leaks into the
 * assistant prompt and rotates per request, destroying prompt-cache hits.
 * Strip it from each system entry before assembling the request.
 */
export function stripAnthropicBillingHeader(text: unknown): string {
  if (typeof text !== "string") return "";
  return text.replace(/^x-anthropic-billing-header:[^\n]*(?:\r?\n)?/i, "");
}

/**
 * The 400 of a request the translator cannot read (a null entry in one of its lists), typed so
 * the client reads these words instead of a TypeError's.
 */
export function invalidRequestError(message: string): Error & {
  statusCode: number;
  errorType: string;
} {
  const error = new Error(message) as Error & { statusCode: number; errorType: string };
  error.statusCode = 400;
  error.errorType = "invalid_request_error";
  return error;
}

/** The system prompt as one text: blocks joined by "\n", billing lines and empty blocks out. */
export function claudeSystemText(system: unknown): string {
  if (Array.isArray(system) && system.some((s) => s == null)) {
    throw invalidRequestError("Invalid request: system holds a null entry.");
  }
  return Array.isArray(system)
    ? system
        .map((s) => stripAnthropicBillingHeader(s.text || ""))
        .filter(Boolean)
        .join("\n")
    : stripAnthropicBillingHeader(system);
}

/**
 * Normalize tool input schema for OpenAI compatibility.
 * OpenAI strict mode requires `properties: {}` on object-type schemas,
 * even for zero-argument tools. Anthropic/MCP tools may omit it.
 */
export function normalizeToolSchema(schema: unknown): Record<string, unknown> {
  const fallback = { type: "object", properties: {} };
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return fallback;
  const s = schema as Record<string, unknown>;
  if (s.type === "object" && !s.properties) {
    return { ...s, properties: {} };
  }
  return s;
}

/**
 * The input schema of Anthropic's own client tools sent by their type, as the SDK
 * (@anthropic-ai/sdk) types them: an upstream that takes only custom tools (Kiro) would
 * otherwise get them without parameters, and the model could not call them. bash: the SDK's
 * bash tool (tools/agent-toolset); memory: BetaMemoryTool20250818Command; web search as a client
 * tool: its `query`. The text editor and computer tools have no input type in the SDK and stay
 * as they are.
 */
const MEMORY_SCHEMA = {
  type: "object",
  properties: {
    command: {
      type: "string",
      enum: ["view", "create", "str_replace", "insert", "delete", "rename"],
      description: "Command type identifier",
    },
    path: { type: "string", description: "Path to the file or directory" },
    view_range: {
      type: "array",
      items: { type: "integer" },
      description: "Optional line range for viewing specific lines (view)",
    },
    file_text: { type: "string", description: "Content to write to the file (create)" },
    old_str: { type: "string", description: "Text to search for and replace (str_replace)" },
    new_str: { type: "string", description: "Text to replace with (str_replace)" },
    insert_line: {
      type: "integer",
      description: "Line number where text should be inserted (insert)",
    },
    insert_text: { type: "string", description: "Text to insert at the specified line (insert)" },
    old_path: { type: "string", description: "Current path of the file or directory (rename)" },
    new_path: { type: "string", description: "New path for the file or directory (rename)" },
  },
  required: ["command"],
};
const BASH_SCHEMA = {
  type: "object",
  properties: {
    command: { type: "string", description: "The command to run" },
    restart: { type: "boolean", description: "Restart the persistent shell before running" },
  },
};
const WEB_SEARCH_SCHEMA = {
  type: "object",
  properties: { query: { type: "string", description: "The search query" } },
  required: ["query"],
};

export function anthropicClientToolSchema(tool: unknown): Record<string, unknown> | null {
  if (!tool || typeof tool !== "object") return null;
  const record = tool as Record<string, unknown>;
  if (record.input_schema !== undefined) return null;
  const type = typeof record.type === "string" ? record.type : "";
  if (/^bash_\d{8}$/.test(type)) return structuredClone(BASH_SCHEMA);
  if (/^memory_\d{8}$/.test(type)) return structuredClone(MEMORY_SCHEMA);
  if (/^web_search_\d{8}$/.test(type)) return structuredClone(WEB_SEARCH_SCHEMA);
  return null;
}

export function normalizeOpenAIReasoningEffort(
  effort: unknown,
  keepMax = false
): string | undefined {
  if (typeof effort !== "string") return undefined;
  const normalized = effort.trim().toLowerCase();
  // OpenAI has no "max"; Kiro does (Claude 4.6+ on Kiro accept output_config.effort "max").
  if (normalized === "max" && !keepMax) return "xhigh";
  return normalized || undefined;
}

/**
 * The effort of the last role:"system" directive that carries one. When the person changes the
 * effort mid-conversation, Claude Code sends it as such a directive; the top-level
 * output_config.effort is only the session's cached default, so the directive is the turn's.
 */
export function lastSystemDirectiveEffort(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== "system") continue;
    const effort = message.output_config?.effort;
    if (typeof effort === "string" && effort.trim()) return effort.trim().toLowerCase();
  }
  return undefined;
}

/**
 * The steps that run before a translator (thinking mode, forced reasoning rules) see only the
 * top-level output_config.effort. Move the last directive's effort there first, so Auto strips
 * it and a forced rule replaces it as they do the top-level one. The directives give up their
 * copy so it is not read a second time. Returns the body unchanged when no directive has one.
 */
export function hoistSystemDirectiveEffort<T>(body: T): T {
  const record = body as unknown as Record<string, unknown> | null;
  if (!record || typeof record !== "object") return body;
  const effort = lastSystemDirectiveEffort(record.messages);
  if (!effort) return body;
  const messages = (record.messages as Array<Record<string, unknown>>).map((message) => {
    if (message?.role !== "system" || !message.output_config) return message;
    const outputConfig = { ...(message.output_config as Record<string, unknown>) };
    delete outputConfig.effort;
    return { ...message, output_config: outputConfig };
  });
  const outputConfig = { ...(record.output_config as Record<string, unknown> | undefined), effort };
  return { ...record, messages, output_config: outputConfig } as T;
}

/**
 * The reasoning effort a Claude request asks for, as a level name (low ... max), "none" for
 * thinking switched off (only with `keepMax`: Kiro's newest models think on their own unless
 * told otherwise), or undefined. Priority: thinking disabled (with `keepMax`) >
 * output_config.effort (Claude Code) >
 * thinking.budget_tokens (Claude native). Budget buckets match the reverse mapping in
 * thinkingBudget.ts::setCustomBudget. An output_config.effort "max" is passed on as "max" for
 * every target: the provider-aware sanitizer that every request goes through at dispatch
 * (sanitizeReasoningEffortForProvider) keeps it where the provider takes it (Ollama Cloud,
 * DeepSeek through opencode-go, Kimi K3) and makes it xhigh or high elsewhere.
 */
export function claudeReasoningEffort(body, keepMax: boolean): string | undefined {
  // Thinking switched off wins over any effort: Claude Code sends `thinking: {type:
  // "disabled"}` together with `output_config.effort` (thinking off in a session, and every
  // session-title call), and the Messages API then answers without thinking.
  if (keepMax && body.thinking?.type === "disabled") return "none";
  // The last system directive's effort (a mid-conversation change) wins over the cached default.
  const outputEffort =
    normalizeOpenAIReasoningEffort(lastSystemDirectiveEffort(body?.messages), true) ||
    normalizeOpenAIReasoningEffort(body.output_config?.effort, true) ||
    "";
  if (outputEffort) return outputEffort;
  if (body.thinking?.type === "enabled" && typeof body.thinking.budget_tokens === "number") {
    const budget = body.thinking.budget_tokens;
    if (budget <= 0) return undefined; // disabled — leave reasoning_effort unset
    if (budget <= 1024) return "low";
    if (budget <= 10240) return "medium";
    if (budget < 131072) return "high";
    return "xhigh";
  }
  // Thinking between tool calls with no effort named: Anthropic's default effort, as for
  // adaptive thinking (Kiro only, whose newest models take the effort field).
  if (keepMax && body.thinking?.type === "between_tools") return "high";
  // Claude Code's helper calls, such as the auto-mode safety check, send "thinking off" and
  // expect a fast answer.
  if (keepMax && body.thinking?.type === "disabled") return "none";
  return undefined;
}

/**
 * The thinking budget a Claude request names (`thinking: {type: "enabled", budget_tokens}`) when
 * no effort is named: for Kiro, the thinking length asked instead of the effort's (a budget of
 * 100000 is not cut to high's 32000). Undefined otherwise.
 */
export function claudeThinkingBudget(body): number | undefined {
  if (body?.output_config?.effort || body?.thinking?.type !== "enabled") return undefined;
  if (lastSystemDirectiveEffort(body?.messages)) return undefined;
  const budget = Number(body.thinking.budget_tokens);
  return budget > 0 ? Math.floor(budget) : undefined;
}

/** "1-3, 5" for [1, 2, 3, 5]. */
function pageList(pages: number[]): string {
  const out: string[] = [];
  for (let i = 0; i < pages.length; i++) {
    let j = i;
    while (j + 1 < pages.length && pages[j + 1] === pages[j] + 1) j++;
    out.push(j > i ? `${pages[i]}-${pages[j]}` : String(pages[i]));
    i = j;
  }
  return out.join(", ");
}

type DocumentParts = { text: string; images: Array<{ mediaType: string; data: string }> };

/**
 * A Claude `document` block for an upstream without document input (Kiro): a text document as
 * text, a PDF as its extracted text plus the images of its scanned pages
 * (open-sse/utils/pdfText.ts), else a note that it cannot be read. Text goes in the `<document>`
 * layout Anthropic's prompting guide uses for long documents (a bare "[PDF ...]" header made the
 * model treat a short page as a label).
 */
export function documentBlockParts(block): DocumentParts {
  const source = block?.source || {};
  const name =
    typeof block?.title === "string" ? block.title.replace(/[<>\r\n]+/g, " ").trim() : "";
  const titled = name ? ` "${name}"` : "";
  const wrap = (kind: string, content: string, notes: string[] = []) =>
    `<document>\n<source>${name ? `${name} (${kind})` : kind}</source>\n${notes.map((n) => `<note>${n}</note>\n`).join("")}<document_content>\n${content}\n</document_content>\n</document>`;
  if (source.type === "text" && typeof source.data === "string") {
    return { text: wrap("text document", source.data), images: [] };
  }
  // A document given as content blocks: its text, and its images.
  if (
    source.type === "content" &&
    (typeof source.content === "string" || Array.isArray(source.content))
  ) {
    const images = (Array.isArray(source.content) ? source.content : [])
      .filter((c) => c?.type === "image" && c.source?.type === "base64")
      .map((c) => ({ mediaType: String(c.source.media_type), data: String(c.source.data) }));
    return { text: wrap("text document", textOfBlocks(source.content)), images };
  }
  if (
    source.type === "base64" &&
    source.media_type === "application/pdf" &&
    typeof source.data === "string"
  ) {
    const pdf = extractPdfText(source.data);
    const chars = pdf ? pdf.text.replace(/\s+/g, "").length : 0;
    // Pages with images and under about 40 characters are scanned: their images go along.
    const scanned = pdf?.images ? pdf.pageChars.flatMap((n, i) => (n < 40 ? [i + 1] : [])) : [];
    const pageImages = scanned.length ? extractPdfPageImages(source.data, scanned) : null;
    const images = (pageImages?.images || []).map((im) => ({
      mediaType: im.mediaType,
      data: im.data,
    }));
    if (pdf && (chars > 0 || images.length > 0)) {
      const notes: string[] = [];
      const attached = (pageImages?.images || []).map((im) => im.page);
      if (attached.length) {
        notes.push(
          `Page${attached.length === 1 ? "" : "s"} ${pageList(attached)} ${attached.length === 1 ? "is a scanned image" : "are scanned images"}, attached as image${attached.length === 1 ? "" : "s"} after this document in page order.`
        );
      }
      const missing = [
        ...(pageImages?.unreadable || []),
        ...scanned.slice(MAX_PDF_PAGE_IMAGES),
      ].sort((a, b) => a - b);
      if (missing.length) {
        notes.push(
          `Page${missing.length === 1 ? "" : "s"} ${pageList(missing)} ${missing.length === 1 ? "is an image" : "are images"} that could not be attached (format, size or count limit).`
        );
      }
      return {
        text: wrap(`PDF, ${pdf.pages} page${pdf.pages === 1 ? "" : "s"}`, pdf.text, notes),
        images,
      };
    }
    return {
      text: `[A PDF file${titled} was attached here, but it has no readable text (scanned or protected). Tell the user if the answer depends on it.]`,
      images: [],
    };
  }
  return {
    text: `[A ${source.media_type || "document"} file${titled} was attached here, but this model cannot read it. Tell the user if the answer depends on it.]`,
    images: [],
  };
}

/** The text blocks of a block list (or a string) joined by line. */
function textOfBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((c) => c && typeof c === "object" && (c as JsonRecord).type === "text")
    .map((c) => String((c as JsonRecord).text ?? ""))
    .join("\n");
}

/** A value as compact JSON for the model, or "" when it cannot be written. */
function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

/** A `search_result` block as text: its title and source, then its text. */
function searchResultText(block: JsonRecord): string {
  const title = typeof block.title === "string" ? block.title : "";
  const source = typeof block.source === "string" ? block.source : "";
  const head = [title, source && `(${source})`].filter(Boolean).join(" ");
  return `[Search result${head ? `: ${head}` : ""}]\n${textOfBlocks(block.content)}`;
}

/**
 * A block an upstream without that block type (Kiro) cannot take, as text in the form the
 * earlier web search turns use, so what the client sent stays in the conversation: search
 * results, MCP connector calls and results, code execution and other server tool results, a
 * compaction summary, a tool reference. A block with nothing readable becomes one line that
 * says what it was. Returns null for the block types read elsewhere.
 */
function otherBlockText(block: JsonRecord): string | null {
  const type = typeof block.type === "string" ? block.type : "";
  switch (type) {
    case "search_result":
      return searchResultText(block);
    case "tool_reference":
      return `[Tool made available: ${String(block.tool_name ?? "")}]`;
    case "mcp_tool_use": {
      const server = typeof block.server_name === "string" ? `${block.server_name}/` : "";
      return `[Called the MCP tool ${server}${String(block.name ?? "")} with input: ${jsonText(block.input ?? {})}]`;
    }
    case "mcp_tool_result":
      return `[Result of the MCP tool call ${String(block.tool_use_id ?? "")}${block.is_error ? " (it failed)" : ""}]\n${textOfBlocks(block.content)}`;
    case "compaction":
      return typeof block.content === "string" && block.content
        ? `[Summary of the earlier conversation]\n${block.content}`
        : "[A summary of the earlier conversation was here, in a form this model cannot read]";
    case "container_upload":
      return `[A file was uploaded to the code execution container: ${String(block.file_id ?? "")}]`;
    case "text":
    case "image":
    case "document":
    case "thinking":
    case "redacted_thinking":
    case "tool_use":
    case "tool_result":
    case "server_tool_use":
    case "web_search_tool_result":
    case "web_fetch_tool_result":
      return null;
  }
  // Code execution, bash and text editor code execution, tool search and the other server tool
  // results: what they returned.
  if (type.endsWith("_tool_result")) {
    const content = block.content as JsonRecord | null | undefined;
    const name = type.slice(0, -"_tool_result".length).replace(/_/g, " ");
    let body = "";
    if (content && typeof content === "object" && !Array.isArray(content)) {
      if (typeof content.error_code === "string") body = `failed: ${content.error_code}`;
      else if (typeof content.stdout === "string" || typeof content.stderr === "string") {
        body = [
          content.stdout ? `stdout:\n${content.stdout}` : "",
          content.stderr ? `stderr:\n${content.stderr}` : "",
          typeof content.return_code === "number" ? `return code: ${content.return_code}` : "",
        ]
          .filter(Boolean)
          .join("\n");
      }
    }
    if (!body) body = jsonText(content);
    return `[Result of the ${name} tool call ${String(block.tool_use_id ?? "")}]\n${body}`;
  }
  return `[A ${type || "content"} block was here; this model cannot read it]`;
}

/** A text part (with the client's cache breakpoint when kept) or an image given by URL. */
export type ClaudeContentPart =
  | { type: "text"; text: unknown; cache_control?: unknown }
  | { type: "image"; url: string }
  | {
      type: "file";
      file: { file_data: string; filename?: string };
      cache_control?: unknown;
    };

/**
 * A Claude `document` block for an upstream that takes OpenAI Chat input: a base64 document (a
 * PDF from Claude Code) becomes the Chat Completions `file` part, which OpenAI reads natively
 * and the Gemini translator turns into inline data; a text or content document becomes its
 * text, and a URL document a line with the URL (a `file` part carries base64 data only).
 */
function documentAsChatPart(
  block: JsonRecord,
  preserveCacheControl: boolean
): ClaudeContentPart | null {
  const source = (block.source || {}) as JsonRecord;
  const title = typeof block.title === "string" && block.title ? block.title : "";
  let part: ClaudeContentPart | null = null;
  if (source.type === "base64" && typeof source.data === "string" && source.data) {
    const mediaType =
      typeof source.media_type === "string" && source.media_type
        ? source.media_type
        : "application/pdf";
    part = {
      type: "file",
      file: {
        file_data: `data:${mediaType};base64,${source.data}`,
        ...(title ? { filename: title } : {}),
      },
    };
  } else if (source.type === "text" || source.type === "content") {
    part = { type: "text", text: documentBlockParts(block).text };
  } else if (source.type === "url" && typeof source.url === "string" && source.url) {
    part = { type: "text", text: `[Document${title ? `: ${title}` : ""}] ${source.url}` };
  }
  if (part && part.type !== "image" && preserveCacheControl && block.cache_control !== undefined) {
    part.cache_control = block.cache_control;
  }
  return part;
}

/** One Claude message's content blocks, read. */
export type ClaudeContentRead = {
  /** Text and images in block order (tool-result images at their tool result's place). */
  parts: ClaudeContentPart[];
  toolCalls: Array<{ id: unknown; name: unknown; arguments: string }>;
  toolResults: Array<{ toolUseId: unknown; content: string; isError: boolean }>;
  /** The last thinking block's text; "" for redacted thinking only; null for no thinking. */
  reasoningContent: string | null;
  /** The signature of that thinking block ("" when none, or not kept). */
  reasoningSignature: string;
  /** Kiro's encrypted reasoning (redacted_thinking data), "" when none or not kept. */
  reasoningRedacted: string;
  /** Types of the blocks that were left out (no OpenAI form and not read as text). */
  omittedTypes: string[];
};

/**
 * Read a Claude message's content blocks.
 * - `preserveCacheControl`: keep the client's cache_control on text parts.
 * - `keepThinkingSignature`: keep thinking signatures and redacted thinking (for Kiro, which
 *   checks the signature; other upstreams never see it).
 * - `documentsAsText`: for an upstream without document input or Anthropic's other block types
 *   (Kiro): document blocks become text (and the images of scanned PDF pages), and so do search
 *   results, MCP and server tool blocks, compaction summaries and tool references
 *   (otherBlockText); otherwise they are left out.
 */
export function readClaudeContent(
  blocks: unknown[],
  opts: {
    preserveCacheControl?: boolean;
    keepThinkingSignature?: boolean;
    documentsAsText?: boolean;
  }
): ClaudeContentRead {
  const preserveCacheControl = opts.preserveCacheControl === true;
  const keepThinkingSignature = opts.keepThinkingSignature === true;
  const parts: ClaudeContentPart[] = [];
  const toolCalls: ClaudeContentRead["toolCalls"] = [];
  const toolResults: ClaudeContentRead["toolResults"] = [];
  let reasoningContent: string | null = null;
  let reasoningSignature = "";
  let reasoningRedacted = "";
  const omittedTypes: string[] = [];

  for (const block of blocks as JsonRecord[]) {
    if (block == null) {
      throw invalidRequestError("Invalid request: a message's content holds a null entry.");
    }
    switch (block.type) {
      case "text": {
        const textPart: { type: "text"; text: unknown; cache_control?: unknown } = {
          type: "text",
          text: block.text,
        };
        // Carry the client's cache_control breakpoint through to
        // caching-capable OpenAI-format providers (DashScope/alibaba, etc.).
        if (preserveCacheControl && block.cache_control !== undefined) {
          textPart.cache_control = block.cache_control;
        }
        parts.push(textPart);
        break;
      }

      case "image": {
        const source = block.source as JsonRecord | undefined;
        if (source?.type === "base64") {
          parts.push({ type: "image", url: `data:${source.media_type};base64,${source.data}` });
        } else if (source?.type === "url" && typeof source.url === "string") {
          parts.push({ type: "image", url: source.url });
        } else {
          // A Files API id (source.type "file") means nothing to another provider; say so
          // instead of answering as if the image had not been sent.
          throw new ImageInputError(
            "An image in this request is given by a file id, which only Anthropic's own API can read. Send it as base64 data or a URL."
          );
        }
        break;
      }

      case "thinking":
        reasoningContent = (block.thinking || block.text || "") as string;
        // The signature belongs to the block whose text is kept (the last one).
        reasoningSignature =
          keepThinkingSignature && typeof block.signature === "string" ? block.signature : "";
        break;

      case "redacted_thinking":
        if (reasoningContent == null) {
          reasoningContent = "";
        }
        // Kiro's encrypted reasoning goes back to Kiro unchanged (redactedContent).
        if (keepThinkingSignature && typeof block.data === "string" && block.data) {
          reasoningRedacted = block.data;
        }
        break;

      // Earlier web search turns (Anthropic's server tool, or TRouteAI's own run of it):
      // upstreams without these block types get them as text, so the results stay in the
      // conversation instead of disappearing.
      case "server_tool_use":
      case "web_search_tool_result": {
        const text = webSearchBlockToText(block);
        if (text) parts.push({ type: "text", text });
        else if (opts.documentsAsText && block.type === "server_tool_use") {
          // Another server tool (code execution, tool search): its call, so its result reads.
          parts.push({
            type: "text",
            text: `[Called the server tool ${String(block.name ?? "")} with input: ${jsonText(block.input ?? {})}]`,
          });
        }
        break;
      }

      // An earlier web fetch (the real tool's result, or TRouteAI's run of it): the page as
      // text, a PDF through the same path as a document block.
      case "web_fetch_tool_result": {
        const res = (block.content || {}) as Record<string, unknown>;
        if (res.type !== "web_fetch_result") {
          const code = typeof res.error_code === "string" ? res.error_code : "";
          parts.push({ type: "text", text: `[The web fetch failed${code ? `: ${code}` : ""}]` });
          break;
        }
        const doc = (res.content || {}) as Record<string, unknown>;
        const url = typeof res.url === "string" ? res.url : "";
        const fetched = documentBlockParts({ ...doc, title: doc.title || url });
        // Text only: this block sits in an assistant turn, which takes no images.
        parts.push({ type: "text", text: `[Fetched ${url}]\n${fetched.text}` });
        break;
      }

      // Kiro has no document input (CodeWhisperer's user message takes text and images only):
      // a text document goes in as text, a PDF as its extracted text (or, with no text, a
      // note that it was attached and cannot be read).
      // Other upstreams get the document itself (documentAsChatPart).
      case "document":
        if (opts.documentsAsText) {
          const doc = documentBlockParts(block);
          parts.push({ type: "text", text: doc.text });
          for (const im of doc.images) {
            parts.push({ type: "image", url: `data:${im.mediaType};base64,${im.data}` });
          }
        } else {
          const part = documentAsChatPart(block, preserveCacheControl);
          if (part) parts.push(part);
        }
        break;

      case "tool_use":
        toolCalls.push({
          id: block.id,
          name: block.name,
          arguments:
            typeof block.input === "string" ? block.input : JSON.stringify(block.input || {}),
        });
        break;

      case "tool_result": {
        let resultContent = "";
        if (typeof block.content === "string") {
          resultContent = block.content;
        } else if (Array.isArray(block.content)) {
          // Keep text in the tool result; lift any images out to the message (a tool
          // message can't carry images). Without this, an image-only tool_result is
          // JSON.stringify'd → base64 as text, which causes "input exceeds the context
          // window" errors upstream.
          const textParts: string[] = [];
          let hasImage = false;
          let hasText = false;
          for (const c of block.content as JsonRecord[]) {
            if (c == null) {
              throw invalidRequestError(
                "Invalid request: the content of a tool_result holds a null entry."
              );
            }
            if (c.type === "text") {
              textParts.push(c.text as string);
              hasText = true;
            } else if (c.type === "image" && (c.source as JsonRecord)?.type === "base64") {
              const source = c.source as JsonRecord;
              parts.push({ type: "image", url: `data:${source.media_type};base64,${source.data}` });
              hasImage = true;
            } else if (
              c.type === "image" &&
              (c.source as JsonRecord)?.type === "url" &&
              typeof (c.source as JsonRecord).url === "string"
            ) {
              parts.push({ type: "image", url: (c.source as JsonRecord).url as string });
              hasImage = true;
            } else if (c.type === "document") {
              // Claude Code's Read tool returns a PDF this way (and TRouteAI's web fetch a
              // page); as JSON it would put the whole base64 file into the prompt. Every
              // target gets the text (and scanned pages as images).
              const doc = documentBlockParts(c);
              textParts.push(doc.text);
              for (const im of doc.images) {
                parts.push({ type: "image", url: `data:${im.mediaType};base64,${im.data}` });
                hasImage = true;
              }
            } else if (
              opts.documentsAsText &&
              (c.type === "search_result" || c.type === "tool_reference")
            ) {
              textParts.push(otherBlockText(c) as string);
              hasText = true;
            }
          }
          // A result whose text blocks are all empty is an empty result (Kiro: "(no output)"),
          // not the JSON of its blocks.
          resultContent =
            textParts.join("\n") ||
            (hasImage
              ? "[tool returned an image; see attached]"
              : hasText && opts.documentsAsText
                ? ""
                : JSON.stringify(block.content));
        } else if (block.content) {
          resultContent = JSON.stringify(block.content);
        }

        toolResults.push({
          toolUseId: block.tool_use_id,
          content: resultContent,
          isError: !!block.is_error,
        });
        break;
      }

      default: {
        const text = opts.documentsAsText ? otherBlockText(block) : null;
        if (text) parts.push({ type: "text", text });
        else if (typeof block.type === "string" && block.type) omittedTypes.push(block.type);
      }
    }
  }

  return {
    parts,
    toolCalls,
    toolResults,
    reasoningContent,
    reasoningSignature,
    reasoningRedacted,
    omittedTypes,
  };
}
