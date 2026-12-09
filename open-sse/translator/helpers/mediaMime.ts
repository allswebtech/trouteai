/**
 * Concrete media types for remote URLs. Gemini's `fileData.mimeType` must be a real IANA media
 * type: the `image/*` wildcard is refused with 400 "Unsupported mime type". The request
 * translators are synchronous and cannot ask the server, so the type comes from the extension of
 * the URL path, which covers the usual case (`.../screenshot.png`, `.../photo.jpg`).
 */

// A Map, not an object literal: a URL ending in `.__proto__` or `.constructor` must not read an
// inherited property and put an object into `mimeType`.
const MEDIA_MIME_BY_EXTENSION = new Map([
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["webp", "image/webp"],
  ["gif", "image/gif"],
  ["heic", "image/heic"],
  ["heif", "image/heif"],
  ["avif", "image/avif"],
  ["pdf", "application/pdf"],
  ["mp4", "video/mp4"],
  ["webm", "video/webm"],
  ["mov", "video/quicktime"],
  ["m4v", "video/x-m4v"],
  ["mp3", "audio/mpeg"],
  ["wav", "audio/wav"],
  ["m4a", "audio/mp4"],
  ["ogg", "audio/ogg"],
  ["flac", "audio/flac"],
]);

/** The lowercase extension of a URL's last path segment, without query or fragment. */
function pathExtensionOf(url: string): string {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    pathname = url.split(/[?#]/, 1)[0] ?? "";
  }
  const filename = pathname.slice(pathname.lastIndexOf("/") + 1);
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot === filename.length - 1) return "";
  let extension = filename.slice(dot + 1);
  try {
    extension = decodeURIComponent(extension);
  } catch {
    // A bad escape keeps the raw extension.
  }
  return extension.toLowerCase();
}

/** The media type of a remote URL from its extension; an unknown one gives `fallback`. */
export function inferMediaMimeTypeFromUrl(
  url: string | null | undefined,
  fallback = "image/jpeg"
): string {
  if (typeof url !== "string" || url.length === 0) return fallback;
  return MEDIA_MIME_BY_EXTENSION.get(pathExtensionOf(url)) ?? fallback;
}
