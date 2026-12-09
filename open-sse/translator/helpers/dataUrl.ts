// Base64 data URLs (`data:<media type>;base64,<data>`) from client content parts.
//
// Some Python and Java clients send MIME-wrapped base64: the data has a line break every 76
// characters. A `(.+)$` match fails on it (`.` stops at the line break), so the part was sent on
// as a URL source (an invalid one) or dropped. Anthropic and others take base64 without
// whitespace, so it is removed.

const PREFIX = "data:";
const MARKER = ";base64,";
const WHITESPACE = /\s+/g;

export interface Base64DataUrl {
  mediaType: string;
  data: string;
}

/**
 * The media type and base64 data of `url`, or null when it is not a base64 data URL. The media
 * type is everything up to the first `;` (as before), and it must be followed by `;base64,`
 * and at least one non-whitespace character.
 */
export function parseBase64DataUrl(url: unknown): Base64DataUrl | null {
  if (typeof url !== "string" || !url.startsWith(PREFIX)) return null;
  const semicolon = url.indexOf(";", PREFIX.length);
  if (semicolon <= PREFIX.length || !url.startsWith(MARKER, semicolon)) return null;
  const raw = url.slice(semicolon + MARKER.length);
  // Only copy the data when it holds whitespace: most data URLs are one line.
  const data = /\s/.test(raw) ? raw.replace(WHITESPACE, "") : raw;
  if (!data) return null;
  return { mediaType: url.slice(PREFIX.length, semicolon), data };
}
