import { CORS_HEADERS, handleCorsOptions } from "@/shared/utils/cors";
import { getChatGptImage } from "@trouteai/open-sse/services/chatgptImageCache.ts";

export async function OPTIONS() {
  return handleCorsOptions();
}

/**
 * Serve a cached ChatGPT-generated image by its opaque cache id.
 *
 * Auth: the authz pipeline treats this as a client API route, so a request needs an API key or
 * the dashboard sign-in cookie (or REQUIRE_API_KEY=false); without one it answers 401 before
 * this handler runs. A browser that loads the image from markdown sends no API key, so the image
 * shows only in the dashboard or with REQUIRE_API_KEY=false. The id is a 128-bit random value
 * and the entry expires after 30 minutes.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const entry = getChatGptImage(id);
  if (!entry) {
    return new Response(JSON.stringify({ error: "Image not found or expired" }), {
      status: 404,
      headers: { "Content-Type": "application/json", ...CORS_HEADERS },
    });
  }
  // entry.bytes is a Buffer (subclass of Uint8Array); pass it directly.
  // Wrapping in `new Uint8Array(...)` would copy the entire payload — up to
  // 8 MB per image — for no benefit.
  return new Response(entry.bytes, {
    status: 200,
    headers: {
      "Content-Type": entry.mime,
      // Allow short browser caching — the id is unique-per-image, so a
      // cache hit is fine and saves a round-trip if the user re-renders
      // the chat. Beyond the in-memory TTL the URL 404s anyway.
      "Cache-Control": "private, max-age=1800",
      "Content-Length": String(entry.bytes.length),
      ...CORS_HEADERS,
    },
  });
}
