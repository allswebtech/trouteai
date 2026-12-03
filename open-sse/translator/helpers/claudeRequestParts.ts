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

/** The system prompt as one text: blocks joined by "\n", billing lines and empty blocks out. */
export function claudeSystemText(system: unknown): string {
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

export function normalizeOpenAIReasoningEffort(
  effort: unknown,
  keepMax = false
): string | undefined {
  if (typeof effort !== "string") return undefined;
  const normalized = effort.toLowerCase();
  // OpenAI has no "max"; Kiro does (Claude 4.6+ on Kiro accept output_config.effort "max").
  if (normalized === "max" && !keepMax) return "xhigh";
  return normalized || undefined;
}

/**
 * The reasoning effort a Claude request asks for, as a level name (low ... max), "none" for
 * thinking switched off (only with `keepMax`: Kiro's newest models think on their own unless
 * told otherwise), or undefined. Priority: output_config.effort (Claude Code) >
 * thinking.budget_tokens (Claude native). Budget buckets match the reverse mapping in
 * thinkingBudget.ts::setCustomBudget. "max" stays "max" only with `keepMax` (Kiro).
 */
export function claudeReasoningEffort(body, keepMax: boolean): string | undefined {
  const outputEffort = normalizeOpenAIReasoningEffort(body.output_config?.effort, keepMax) || "";
  if (outputEffort) return outputEffort;
  if (body.thinking?.type === "enabled" && typeof body.thinking.budget_tokens === "number") {
    const budget = body.thinking.budget_tokens;
    if (budget <= 0) return undefined; // disabled — leave reasoning_effort unset
    if (budget <= 1024) return "low";
    if (budget <= 10240) return "medium";
    if (budget < 131072) return "high";
    return "xhigh";
  }
  // Claude Code's helper calls, such as the auto-mode safety check, send "thinking off" and
  // expect a fast answer.
  if (keepMax && body.thinking?.type === "disabled") return "none";
  return undefined;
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

/** A text part (with the client's cache breakpoint when kept) or an image given by URL. */
export type ClaudeContentPart =
  { type: "text"; text: unknown; cache_control?: unknown } | { type: "image"; url: string };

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
};

/**
 * Read a Claude message's content blocks.
 * - `preserveCacheControl`: keep the client's cache_control on text parts.
 * - `keepThinkingSignature`: keep thinking signatures and redacted thinking (for Kiro, which
 *   checks the signature; other upstreams never see it).
 * - `documentsAsText`: document blocks become text (and the images of scanned PDF pages), for
 *   an upstream without document input (Kiro); otherwise they are left out.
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

  for (const block of blocks as JsonRecord[]) {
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
      case "document":
        if (opts.documentsAsText) {
          const doc = documentBlockParts(block);
          parts.push({ type: "text", text: doc.text });
          for (const im of doc.images) {
            parts.push({ type: "image", url: `data:${im.mediaType};base64,${im.data}` });
          }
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
          for (const c of block.content as JsonRecord[]) {
            if (c.type === "text") {
              textParts.push(c.text as string);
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
            }
          }
          resultContent =
            textParts.join("\n") ||
            (hasImage ? "[tool returned an image; see attached]" : JSON.stringify(block.content));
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
    }
  }

  return {
    parts,
    toolCalls,
    toolResults,
    reasoningContent,
    reasoningSignature,
    reasoningRedacted,
  };
}
