import { buildModalityBridgeHeader } from "./bridgeStats";

export type ModalityBridgeResponseHeaders = Partial<Record<"x-trouteai-modality-bridge", string>>;

export function buildModalityBridgeResponseHeaders(
  results: Array<{
    guardrail: string;
    meta?: Record<string, unknown> | null;
  }>
): ModalityBridgeResponseHeaders | null {
  const headers: ModalityBridgeResponseHeaders = {};
  const modality = buildModalityBridgeHeader(results);
  if (modality) headers["x-trouteai-modality-bridge"] = modality;
  return Object.keys(headers).length ? headers : null;
}

/** Reuses the response stream; immutable upstream header objects get a shallow response clone. */
export function withModalityBridgeResponseHeaders(
  response: Response,
  value: string | ModalityBridgeResponseHeaders | null
): Response {
  if (!response || !value) return response;
  const headers = typeof value === "string" ? { "x-trouteai-modality-bridge": value } : value;
  try {
    for (const [name, content] of Object.entries(headers)) response.headers.set(name, content);
    return response;
  } catch {
    const cloned = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    for (const [name, content] of Object.entries(headers)) cloned.headers.set(name, content);
    return cloned;
  }
}
