/**
 * OpenAI-style image parts inside tool results, as Claude `image` blocks.
 *
 * A user turn's `image_url` part already becomes a Claude image block. A `role: "tool"` message
 * or a nested `tool_result` whose content holds OpenAI parts (a tool that returns a screenshot or
 * a file it read) went through unchanged, and Claude refuses an `image_url` block inside
 * `tool_result.content` with a 400 on that turn and every later one.
 */

type ClaudeImageBlock = {
  type: "image";
  source: { type: "base64"; media_type: string; data: string } | { type: "url"; url: string };
};

const BASE64_MARKER = ";base64,";

/** The URL text of an OpenAI `image_url` value: a string, or `{ url }`. "" when there is none. */
export function extractOpenAiImageUrl(imageUrl: unknown): string {
  if (typeof imageUrl === "string") return imageUrl;
  if (imageUrl && typeof imageUrl === "object" && !Array.isArray(imageUrl)) {
    const url = (imageUrl as { url?: unknown }).url;
    if (typeof url === "string") return url;
  }
  return "";
}

/**
 * A data URL as a base64 source, any other URL as a url source, null for an empty value. A data
 * URL is split with indexOf instead of a regex (it can be megabytes long), and line breaks in
 * MIME-wrapped base64 are removed.
 */
export function urlToClaudeImageBlock(url: string): ClaudeImageBlock | null {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("data:")) {
    const marker = trimmed.indexOf(BASE64_MARKER);
    const mediaType = marker > 5 ? trimmed.slice(5, marker) : "";
    const data = marker > 5 ? trimmed.slice(marker + BASE64_MARKER.length) : "";
    if (!mediaType || mediaType.includes(";") || !data) return null;
    return {
      type: "image",
      source: { type: "base64", media_type: mediaType, data: data.replace(/\s+/g, "") },
    };
  }
  return { type: "image", source: { type: "url", url: trimmed } };
}

/**
 * True for the image parts that are not Claude's yet: an OpenAI `image_url` part, or an AI SDK
 * `{type: "image", image: "<url>"}` part. A Claude image block (`{type: "image", source}`) is not one.
 */
function isOpenAiImagePart(part: Record<string, unknown>): boolean {
  if (part.type === "image_url") return true;
  return part.type === "image" && part.source === undefined && typeof part.image === "string";
}

/**
 * One OpenAI or AI SDK image part as a Claude image block. null when the part is not such an
 * image part (keep it as it is), or when it has no usable URL.
 */
export function openAiImagePartToClaudeBlock(
  part: Record<string, unknown>
): ClaudeImageBlock | null {
  if (!isOpenAiImagePart(part)) return null;
  return urlToClaudeImageBlock(
    part.type === "image_url" ? extractOpenAiImageUrl(part.image_url) : String(part.image)
  );
}

// A cache marker on the replaced part stays on the image (the caller hoists it onto the
// tool_result, the only place the service accepts it).
function withCacheControl(image: ClaudeImageBlock, part: Record<string, unknown>) {
  return part.cache_control === undefined ? image : { ...image, cache_control: part.cache_control };
}

/**
 * Rewrite the OpenAI `image_url` parts (and AI SDK `{type: "image", image: "<url>"}` parts) of a
 * tool result's content as Claude image blocks; nested tool_result arrays are walked too. An
 * image part with no usable URL is dropped, since Claude would refuse it. Blocks that are
 * already Claude's are kept as they are. Returns the same array when nothing changes, so an
 * ordinary text result costs no copy.
 */
export function normalizeToolResultImages(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  let changed = false;
  const out: unknown[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object" || Array.isArray(block)) {
      out.push(block);
      continue;
    }
    const rec = block as Record<string, unknown>;
    if (isOpenAiImagePart(rec)) {
      changed = true;
      const image = openAiImagePartToClaudeBlock(rec);
      if (image) out.push(withCacheControl(image, rec));
      continue;
    }
    if (rec.type === "tool_result" && Array.isArray(rec.content)) {
      const nested = normalizeToolResultImages(rec.content);
      if (nested !== rec.content) {
        changed = true;
        out.push({ ...rec, content: nested });
        continue;
      }
    }
    out.push(rec);
  }
  return changed ? out : content;
}
